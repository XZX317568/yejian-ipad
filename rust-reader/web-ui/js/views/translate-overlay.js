/* ==========================================================================
   页间 v6 · 沉浸式 AI 多模态漫画翻译无损叠层 + 跨页术语表
   - 原图 / 译文 / 双语 三态切换（原图永不被改写）
   - 按 box_2d [ymin, xmin, ymax, xmax] (0..1000) 在等比容器上精准渲染气泡
   - 支持日漫竖排 (writing-mode: vertical-rl) 与横排自适应字号
   - 双语悬浮对照卡：原文 / 译文 / 注释 / 内联编辑持久保存 / 锁定到术语表
   - 单页强制重译、整章静默预译、跨页术语表可视化管理
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import {
  store,
  openModal,
  showToast,
  esc,
  navigate,
} from '../state.js';
import {
  hexToRgba,
  resolveBubbleVisualMeta,
  formatVerticalTextHtml,
  formatHorizontalTextHtml,
  fitBubbleLayout,
  renderStyleLabel,
} from './translate-layout.js';
import { openCharactersDrawer } from './translate-characters.js';

export { openCharactersDrawer };

const KIND_LABELS = {
  dialogue: '对白',
  thought: '独白',
  narration: '旁白',
  sfx: '拟声词',
  sign: '招牌/标识',
};

const STYLE_PRESETS = [
  { id: 'natural', label: '自然地道', desc: '口语流畅、贴合角色语气' },
  { id: 'shonen', label: '热血少年', desc: '张力饱满、台词干脆有力' },
  { id: 'light_novel', label: '轻小说吐槽', desc: '节奏轻快、保留网感与吐槽味' },
  { id: 'literal', label: '忠实直译', desc: '紧贴原句结构与字面含义' },
];

function normalizeStylePreset(preset) {
  const s = String(preset || '').trim().toLowerCase();
  return STYLE_PRESETS.some((it) => it.id === s) ? s : 'natural';
}

function normalizeGlossaryList(res) {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.entries)) return res.entries;
  if (Array.isArray(res?.glossary)) return res.glossary;
  return [];
}

/**
 * 独立「本书术语表」抽屉（详情页与阅读器共用）
 */
export async function openGlossaryDrawer(workId, workTitle = '', { suggestedEntries = [], onChanged = null } = {}) {
  const safeWorkId = String(workId || 'default');
  let entries = [];
  try {
    const res = await api.getGlossary(safeWorkId);
    entries = normalizeGlossaryList(res).map((e) => ({
      source: String(e.source || ''),
      target: String(e.target || ''),
      note: String(e.note || ''),
      locked: Boolean(e.locked),
    }));
  } catch {
    entries = [];
  }

  const renderBody = (panel, close) => {
    const body = panel.querySelector('.modal-body');
    if (!body) return;

    const lockedSources = new Set(
      entries
        .filter((e) => e.locked)
        .map((e) => e.source.trim().toLowerCase())
        .filter(Boolean),
    );
    const seenSuggested = new Set();
    const pendingSuggestions = (suggestedEntries || []).filter((s) => {
      const src = String(s?.source || '').trim().toLowerCase();
      if (!src || lockedSources.has(src) || seenSuggested.has(src)) return false;
      seenSuggested.add(src);
      return true;
    });

    body.innerHTML = `
      <p class="text-muted" style="margin:0 0 12px;font-size:13px;">
        作品 <strong>${esc(workTitle || safeWorkId)}</strong> 的跨页语境术语表。开启「锁定」后，大模型翻译后续页时会优先严格遵循你的译法。
      </p>

      ${pendingSuggestions.length ? `
        <div style="margin-bottom:14px;padding:12px;border-radius:var(--r-md);background:var(--bg-secondary);">
          <div style="font-size:12px;font-weight:700;margin-bottom:8px;color:var(--ink-2);">AI 建议加入的新术语</div>
          <div class="chip-row">
            ${pendingSuggestions.map((s, idx) => `
              <button type="button" class="chip" data-adopt-suggest="${idx}">
                <span>${esc(s.source)} → ${esc(s.target)}</span>
                ${iconHtml('plus', 'icon-sm')}
              </button>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <div style="padding:12px;border-radius:var(--r-md);background:var(--bg-secondary);margin-bottom:14px;">
        <div style="font-size:12px;font-weight:700;margin-bottom:8px;color:var(--ink-2);">新增术语</div>
        <div class="form-grid-2" style="margin-bottom:8px;">
          <input id="gl-new-src" class="input" type="text" placeholder="原文（如 煉獄杏寿郎 / Gear 5）" />
          <input id="gl-new-dst" class="input" type="text" placeholder="译文（如 炼狱杏寿郎 / 五档）" />
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <input id="gl-new-note" class="input" type="text" style="flex:1 1 180px;" placeholder="语境备注（角色身份/敬语习惯，可选）" />
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;white-space:nowrap;">
            <input id="gl-new-locked" type="checkbox" checked /> 锁定
          </label>
          <button type="button" class="btn btn-primary btn-sm" id="gl-add-btn">
            ${iconHtml('plus', 'icon-sm')}<span>添加</span>
          </button>
        </div>
      </div>

      <div id="gl-list">
        ${entries.length === 0 ? `
          <div class="empty-state" style="padding:28px 12px;">
            <p class="empty-desc" style="margin:0;">暂无术语条目。添加人名、地名或专有招式后，跨页翻译会自动保持一致。</p>
          </div>
        ` : entries.map((item, idx) => `
          <div class="glossary-row" data-gl-idx="${idx}">
            <div style="display:flex;flex-direction:column;gap:6px;min-width:0;">
              <input class="input" data-gl-field="source" value="${esc(item.source)}" placeholder="原文" style="min-height:38px;padding:6px 10px;" />
              <input class="input" data-gl-field="note" value="${esc(item.note)}" placeholder="语境备注（可选）" style="min-height:34px;padding:5px 10px;font-size:12px;" />
            </div>
            <div style="display:flex;flex-direction:column;gap:6px;min-width:0;">
              <input class="input" data-gl-field="target" value="${esc(item.target)}" placeholder="译文" style="min-height:38px;padding:6px 10px;" />
              <div style="font-size:11px;color:${item.locked ? 'var(--accent-text)' : 'var(--ink-3)'};font-weight:600;">
                ${item.locked ? '已锁定 · 强制一致' : '未锁定 · 供参考'}
              </div>
            </div>
            <div style="display:flex;gap:4px;align-items:center;">
              <button type="button" class="icon-btn" data-gl-toggle-lock="${idx}" title="${item.locked ? '取消锁定' : '锁定译法'}">
                ${iconHtml(item.locked ? 'lock' : 'unlock', 'icon-sm')}
              </button>
              <button type="button" class="icon-btn" data-gl-del="${idx}" title="删除条目" style="color:var(--red);">
                ${iconHtml('trash', 'icon-sm')}
              </button>
            </div>
          </div>
        `).join('')}
      </div>
    `;

    body.querySelectorAll('[data-adopt-suggest]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = pendingSuggestions[Number(btn.dataset.adoptSuggest)];
        if (!s) return;
        const source = String(s.source || '').trim();
        const key = source.toLowerCase();
        const existingIdx = entries.findIndex(
          (e) => e.source.trim().toLowerCase() === key,
        );
        if (existingIdx >= 0) {
          const prev = entries[existingIdx];
          const upgraded = {
            source: prev.source.trim() || source,
            target: prev.target.trim() || String(s.target || '').trim(),
            note: prev.note.trim() || String(s.note || '').trim(),
            locked: true,
          };
          entries.splice(existingIdx, 1);
          entries.unshift(upgraded);
        } else {
          entries.unshift({
            source,
            target: String(s.target || '').trim(),
            note: String(s.note || '').trim(),
            locked: true,
          });
        }
        bridge.haptic('light');
        renderBody(panel, close);
      });
    });

    body.querySelector('#gl-add-btn')?.addEventListener('click', () => {
      const source = body.querySelector('#gl-new-src').value.trim();
      const target = body.querySelector('#gl-new-dst').value.trim();
      const note = body.querySelector('#gl-new-note').value.trim();
      const locked = body.querySelector('#gl-new-locked').checked;
      if (!source || !target) {
        showToast('请同时填写原文与译文', 'error');
        return;
      }
      const existingIdx = entries.findIndex(
        (e) => e.source.trim().toLowerCase() === source.toLowerCase(),
      );
      if (existingIdx >= 0) {
        entries[existingIdx] = { source, target, note, locked };
      } else {
        entries.unshift({ source, target, note, locked });
      }
      bridge.haptic('light');
      renderBody(panel, close);
    });

    body.querySelectorAll('.glossary-row').forEach((row) => {
      const idx = Number(row.dataset.glIdx);
      row.querySelectorAll('[data-gl-field]').forEach((input) => {
        input.addEventListener('input', () => {
          if (entries[idx]) entries[idx][input.dataset.glField] = input.value;
        });
      });
    });

    body.querySelectorAll('[data-gl-toggle-lock]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.glToggleLock);
        if (!entries[idx]) return;
        entries[idx].locked = !entries[idx].locked;
        renderBody(panel, close);
      });
    });

    body.querySelectorAll('[data-gl-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.glDel);
        entries.splice(idx, 1);
        renderBody(panel, close);
      });
    });
  };

  openModal({
    title: '本书术语表（Glossary）',
    sheet: true,
    wide: true,
    bodyHtml: '<div class="empty-state"><div class="spinner"></div></div>',
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="gl-save-btn">保存术语表</button>
    `,
    onMount: (panel, close) => {
      renderBody(panel, close);
      panel.querySelector('#gl-save-btn')?.addEventListener('click', async () => {
        const cleaned = entries
          .map((e) => ({
            source: String(e.source || '').trim(),
            target: String(e.target || '').trim(),
            note: String(e.note || '').trim(),
            locked: Boolean(e.locked),
          }))
          .filter((e) => e.source && e.target);
        await api.putGlossary(safeWorkId, cleaned);
        bridge.haptic('success');
        showToast(`已保存 ${cleaned.length} 条术语`, 'success');
        close();
        if (onChanged) onChanged(cleaned);
      });
    },
  });
}

/**
 * 创建绑定于当前阅读器会话的 AI 翻译叠层控制器
 */
export function createTranslateController(ctx) {
  const SFX_MODE_KEY = 'yejian_translate_sfx_mode_v1';
  const FONT_SCALE_KEY = 'yejian_translate_font_scale_v1';

  const loadSfxMode = () => {
    try {
      const v = window.localStorage?.getItem(SFX_MODE_KEY);
      return ['floating', 'overlay', 'hidden'].includes(v) ? v : 'floating';
    } catch { return 'floating'; }
  };
  const loadFontScale = () => {
    try {
      const n = Number(window.localStorage?.getItem(FONT_SCALE_KEY));
      if (Number.isFinite(n) && n >= 0.8 && n <= 1.4) return Math.round(n * 10) / 10;
    } catch { /* ignore */ }
    return 1.0;
  };

  const validModes = ['original', 'translated', 'bilingual', 'study'];
  const defaultMode = validModes.includes(store.appSettings.default_translate_mode)
    ? store.appSettings.default_translate_mode
    : 'original';

  const state = {
    mode: defaultMode,
    sfxMode: loadSfxMode(),     // 'floating' | 'overlay' | 'hidden'
    fontScale: loadFontScale(), // 0.8 .. 1.4
    xrayActive: false,
    batchConfirmOpen: false,
    cache: new Map(),           // pageIndex -> PageTranslationResult
    inflight: new Map(),        // pageIndex -> Promise
    lastFgAt: new Map(),        // pageIndex -> timestamp of latest foreground response
    errors: new Map(),          // pageIndex -> string
    selected: null,             // { pageIndex, bubbleId } | null
    editing: false,
    lastPrefetchedPage: -1,
    destroyed: false,
    resizeObservers: new Map(), // frameEl -> ResizeObserver
    compactedPages: new Set(),  // pageHash 已自动精简
    compactingPages: new Set(), // pageHash 正在纯文本精简中
    compactTimers: new Map(),   // pageHash -> timeoutId
    animatedPages: new Map(),   // pageIndex -> versionKey（仅首次/重译淡入，零闪烁）
    explainCache: new Map(),    // `${pageHash}:${bubbleId}` -> { literal, nuance, cultural_note, tone }
    explainErrors: new Map(),   // `${pageHash}:${bubbleId}` -> string
    explainLoadingKey: '',      // 正在解说的缓存键
    explainExpandedKey: '',     // 当前展开的解说缓存键
    batchPrefetch: {
      status: 'idle',           // 'idle' | 'running' | 'paused' | 'completed' | 'cancelled'
      total: 0,
      completed: 0,
      failed: 0,
      currentPage: -1,
      queue: [],
      runId: 0,
    },
    drawerUpdater: null,        // 翻译抽屉打开时的实时刷新回调
    regionSelect: {
      active: false,            // 是否处于局部框选补译模式
      submitting: false,        // 是否正在提交局部补译请求
      targetPage: -1,           // 正在补译的页码
    },
  };

  let boundRoot = null;
  let rootClickHandler = null;
  let windowKeydownHandler = null;

  function ensureRootDelegation() {
    if (state.destroyed) return;
    const root = ctx.getReaderRoot?.();
    if (root && root !== boundRoot) {
      if (boundRoot && rootClickHandler) {
        boundRoot.removeEventListener('click', rootClickHandler, true);
      }
      boundRoot = root;
      rootClickHandler = (e) => {
        if (state.destroyed) return;
        const toggleBtn = e.target?.closest?.('[data-tr-region-toggle]');
        if (toggleBtn) {
          e.preventDefault();
          e.stopPropagation();
          toggleRegionSelectMode();
          return;
        }
        const cancelBtn = e.target?.closest?.('[data-tr-region-cancel]');
        if (cancelBtn) {
          e.preventDefault();
          e.stopPropagation();
          exitRegionSelectMode();
        }
      };
      boundRoot.addEventListener('click', rootClickHandler, true);
    }
    if (!windowKeydownHandler && typeof window !== 'undefined') {
      windowKeydownHandler = (e) => {
        if (state.destroyed || !state.regionSelect.active) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          exitRegionSelectMode();
        }
      };
      window.addEventListener('keydown', windowKeydownHandler);
    }
  }

  function enterRegionSelectMode() {
    if (state.destroyed) return;
    ensureRootDelegation();
    if (state.mode === 'original') {
      state.mode = 'translated';
    }
    state.selected = null;
    state.editing = false;
    clearBilingualCard();
    state.regionSelect.active = true;
    state.regionSelect.submitting = false;
    state.regionSelect.targetPage = -1;
    bridge.haptic('light');
    ctx.onStateChange?.();
    ctx.onReRenderOverlays?.();
  }

  function exitRegionSelectMode({ silent = false } = {}) {
    if (!state.regionSelect.active && !state.regionSelect.submitting) return;
    state.regionSelect.active = false;
    state.regionSelect.submitting = false;
    state.regionSelect.targetPage = -1;
    if (!silent) bridge.haptic('light');
    ctx.onStateChange?.();
    ctx.onReRenderOverlays?.();
  }

  function toggleRegionSelectMode() {
    if (state.regionSelect.active) {
      exitRegionSelectMode();
    } else {
      enterRegionSelectMode();
    }
  }

  function mergeRegionResultIntoCache(pageIndex, res, fallbackBox2d) {
    if (!res || typeof res !== 'object') return false;
    if (Array.isArray(res.bubbles)) {
      state.cache.set(pageIndex, res);
      return true;
    }
    const candidate = res.bubble && typeof res.bubble === 'object'
      ? res.bubble
      : (res.translated !== undefined || res.original !== undefined ? res : null);
    if (!candidate) return false;

    const existing = state.cache.get(pageIndex);
    const prevBubbles = Array.isArray(existing?.bubbles) ? existing.bubbles.slice() : [];
    const normalizedBubble = {
      ...candidate,
      id: candidate.id ?? `region_${Date.now()}_${prevBubbles.length + 1}`,
      box_2d: Array.isArray(candidate.box_2d) && candidate.box_2d.length === 4
        ? candidate.box_2d
        : fallbackBox2d,
    };
    const nextIdx = prevBubbles.findIndex((b) => String(b.id) === String(normalizedBubble.id));
    if (nextIdx >= 0) {
      prevBubbles[nextIdx] = normalizedBubble;
    } else {
      prevBubbles.push(normalizedBubble);
    }
    state.cache.set(pageIndex, {
      ...(existing || {}),
      page_hash: res.page_hash || existing?.page_hash || '',
      model: res.model || existing?.model || '',
      bubbles: prevBubbles,
    });
    return true;
  }

  async function submitRegionTranslate(pageIndex, box2d, boxEl) {
    if (state.destroyed || state.regionSelect.submitting) return;
    const bookId = ctx.getBookId?.() || '';
    const workId = ctx.getWorkId?.() || bookId || 'default';
    if (!bookId) {
      boxEl?.remove();
      showToast('当前页面暂不支持局部框选补译', 'error', 2400);
      return;
    }

    state.regionSelect.submitting = true;
    state.regionSelect.targetPage = pageIndex;
    boxEl?.classList.add('is-submitting');
    ctx.onStateChange?.();

    try {
      const res = await api.translateRegion({
        book_id: bookId,
        page_idx: pageIndex,
        work_id: workId,
        box_2d: box2d,
      });
      if (state.destroyed) return;
      const merged = mergeRegionResultIntoCache(pageIndex, res, box2d);
      if (!merged) {
        throw new Error('补译返回格式无效，请重试');
      }
      state.errors.delete(pageIndex);
      state.regionSelect.active = false;
      state.regionSelect.submitting = false;
      state.regionSelect.targetPage = -1;
      if (state.mode === 'original') {
        state.mode = 'translated';
      }
      syncBatchCounts();
      notifyDrawerProgress();
      bridge.haptic('success');
      showToast('局部补译已添加', 'success', 1800);
      ctx.onStateChange?.();
      ctx.onReRenderOverlays?.();
    } catch (err) {
      if (state.destroyed) return;
      state.regionSelect.submitting = false;
      state.regionSelect.targetPage = -1;
      boxEl?.remove();
      bridge.haptic('error');
      showToast(err?.message || '局部补译失败，请重新框选重试', 'error', 2800);
      ctx.onStateChange?.();
    }
  }

  function mountRegionSelectStage(frameEl, pageIndex) {
    const stage = document.createElement('div');
    stage.className = 'translate-region-stage';
    stage.setAttribute('role', 'application');
    stage.setAttribute('aria-label', '拖动框选漏译区域');

    let activePointerId = null;
    let startX = 0;
    let startY = 0;
    let curX = 0;
    let curY = 0;
    let boxEl = null;

    const getLocalPoint = (e) => {
      const rect = stage.getBoundingClientRect();
      const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
      const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
      return { x, y, rect };
    };

    const updateBoxRect = () => {
      if (!boxEl) return;
      const left = Math.min(startX, curX);
      const top = Math.min(startY, curY);
      const width = Math.abs(curX - startX);
      const height = Math.abs(curY - startY);
      boxEl.style.left = `${left}px`;
      boxEl.style.top = `${top}px`;
      boxEl.style.width = `${width}px`;
      boxEl.style.height = `${height}px`;
    };

    stage.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    stage.addEventListener('pointerdown', (e) => {
      if (state.regionSelect.submitting) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const { x, y } = getLocalPoint(e);
      activePointerId = e.pointerId;
      startX = x;
      startY = y;
      curX = x;
      curY = y;
      stage.querySelectorAll('.translate-region-box').forEach((el) => el.remove());
      boxEl = document.createElement('div');
      boxEl.className = 'translate-region-box';
      stage.appendChild(boxEl);
      updateBoxRect();
      try {
        stage.setPointerCapture?.(e.pointerId);
      } catch {
        // ignore
      }
    });

    stage.addEventListener('pointermove', (e) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      e.preventDefault();
      e.stopPropagation();
      const { x, y } = getLocalPoint(e);
      curX = x;
      curY = y;
      updateBoxRect();
    });

    const finishDrag = (e, cancelled) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        if (stage.hasPointerCapture?.(e.pointerId)) {
          stage.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      const { x, y, rect } = getLocalPoint(e);
      curX = x;
      curY = y;
      activePointerId = null;

      if (cancelled || rect.width <= 0 || rect.height <= 0) {
        boxEl?.remove();
        boxEl = null;
        return;
      }

      const left = Math.min(startX, curX);
      const right = Math.max(startX, curX);
      const top = Math.min(startY, curY);
      const bottom = Math.max(startY, curY);
      const widthRatio = (right - left) / rect.width;
      const heightRatio = (bottom - top) / rect.height;

      // 忽略过小选框（宽或高 < 2%）防误触
      if (widthRatio < 0.02 || heightRatio < 0.02) {
        boxEl?.remove();
        boxEl = null;
        return;
      }

      updateBoxRect();
      const ymin = Math.max(0, Math.min(999, Math.round((top / rect.height) * 1000)));
      const xmin = Math.max(0, Math.min(999, Math.round((left / rect.width) * 1000)));
      const ymax = Math.max(ymin + 1, Math.min(1000, Math.round((bottom / rect.height) * 1000)));
      const xmax = Math.max(xmin + 1, Math.min(1000, Math.round((right / rect.width) * 1000)));
      const submittedBox = boxEl;
      boxEl = null;
      submitRegionTranslate(pageIndex, [ymin, xmin, ymax, xmax], submittedBox);
    };

    stage.addEventListener('pointerup', (e) => finishDrag(e, false));
    stage.addEventListener('pointercancel', (e) => finishDrag(e, true));

    frameEl.appendChild(stage);
  }

  ensureRootDelegation();

  function notifyDrawerProgress() {
    if (typeof state.drawerUpdater === 'function') {
      try {
        state.drawerUpdater();
      } catch {
        state.drawerUpdater = null;
      }
    }
  }

  function syncBatchCounts() {
    const bp = state.batchPrefetch;
    const total = ctx.getTotalPages?.() || bp.total || 0;
    bp.total = total;
    if (total > 0) {
      let cachedCount = 0;
      for (let i = 0; i < total; i += 1) {
        if (state.cache.has(i)) cachedCount += 1;
      }
      bp.completed = Math.min(total, cachedCount);
    }
  }

  async function runBatchPrefetchLoop(runId) {
    const bp = state.batchPrefetch;
    while (
      !state.destroyed
      && bp.status === 'running'
      && bp.runId === runId
      && bp.queue.length > 0
    ) {
      const nextPage = bp.queue.shift();
      if (!Number.isInteger(nextPage) || nextPage < 0) continue;
      if (state.cache.has(nextPage)) {
        syncBatchCounts();
        notifyDrawerProgress();
        continue;
      }
      bp.currentPage = nextPage;
      notifyDrawerProgress();
      const res = await translateSinglePage(nextPage);
      if (state.destroyed || bp.runId !== runId) return;
      if (!res && !state.cache.has(nextPage)) {
        bp.failed += 1;
      }
      syncBatchCounts();
      notifyDrawerProgress();
    }

    if (state.destroyed || bp.runId !== runId) return;
    if (bp.status === 'running' && bp.queue.length === 0) {
      bp.status = 'completed';
      bp.currentPage = -1;
      syncBatchCounts();
      notifyDrawerProgress();
      ctx.onStateChange?.();
      showToast(
        bp.failed > 0
          ? `整章预译完成（${bp.completed}/${bp.total} 页，${bp.failed} 页失败）`
          : `整章预译完成（共 ${bp.completed}/${bp.total} 页）`,
        bp.failed > 0 ? 'info' : 'success',
      );
    }
  }

  function startChapterPrefetch(startPage = 0, { maxCount = 0 } = {}) {
    if (state.destroyed) return;
    const total = ctx.getTotalPages?.() || 0;
    if (total <= 0) {
      showToast('当前章节暂无可预译页面', 'info');
      return;
    }
    const bp = state.batchPrefetch;
    const safeStart = Math.max(0, Math.min(total - 1, Number(startPage) || 0));
    const ordered = [];
    for (let i = safeStart; i < total; i += 1) ordered.push(i);
    for (let i = 0; i < safeStart; i += 1) ordered.push(i);
    let pending = ordered.filter((p) => !state.cache.has(p));
    if (maxCount > 0 && pending.length > maxCount) {
      pending = pending.slice(0, maxCount);
    }

    syncBatchCounts();
    if (pending.length === 0) {
      bp.status = 'completed';
      bp.currentPage = -1;
      bp.queue = [];
      bp.failed = 0;
      notifyDrawerProgress();
      showToast(`本章全部 ${total} 页均已缓存译文`, 'success');
      return;
    }

    bp.runId += 1;
    const runId = bp.runId;
    bp.status = 'running';
    bp.total = total;
    bp.failed = 0;
    bp.queue = pending;
    bp.currentPage = pending[0];

    // 复用现有后端静默预译接口预热后续邻页
    const bookId = ctx.getBookId?.() || '';
    if (bookId) {
      api.prefetchTranslate({
        work_id: ctx.getWorkId?.() || bookId,
        book_id: bookId,
        current_page: safeStart,
        total_pages: total,
        direction: 'forward',
        prev_summaries: collectPrevSummaries(safeStart + 1),
        prev_dialogues: collectPrevDialogues(safeStart + 1),
      }).catch(() => {
        // 静默预热失败时由前台队列继续兜底完成
      });
    }

    notifyDrawerProgress();
    ctx.onStateChange?.();
    runBatchPrefetchLoop(runId);
  }

  function pauseChapterPrefetch() {
    const bp = state.batchPrefetch;
    if (bp.status !== 'running') return;
    bp.status = 'paused';
    notifyDrawerProgress();
    ctx.onStateChange?.();
  }

  function resumeChapterPrefetch() {
    const bp = state.batchPrefetch;
    if (bp.status !== 'paused') return;
    bp.runId += 1;
    const runId = bp.runId;
    bp.status = 'running';
    notifyDrawerProgress();
    ctx.onStateChange?.();
    runBatchPrefetchLoop(runId);
  }

  function cancelChapterPrefetch() {
    const bp = state.batchPrefetch;
    if (bp.status !== 'running' && bp.status !== 'paused') return;
    bp.runId += 1;
    bp.status = 'cancelled';
    bp.queue = [];
    bp.currentPage = -1;
    syncBatchCounts();
    notifyDrawerProgress();
    ctx.onStateChange?.();
  }

  function getMode() {
    return state.mode;
  }

  function setMode(nextMode) {
    if (!validModes.includes(nextMode)) return;
    state.mode = nextMode;
    if (nextMode === 'original') {
      state.selected = null;
      state.editing = false;
      state.regionSelect.active = false;
      state.regionSelect.submitting = false;
      state.regionSelect.targetPage = -1;
      clearBilingualCard();
    }
    bridge.haptic('light');
    ctx.onStateChange?.();
    ctx.onReRenderOverlays?.();
    if (nextMode !== 'original') {
      const visible = ctx.getVisiblePages?.() || [];
      ensurePagesTranslated(visible);
    }
  }

  function setXrayPeeking(active) {
    const next = Boolean(active) && (state.mode === 'translated' || state.mode === 'bilingual');
    if (state.xrayActive === next) return;
    state.xrayActive = next;
    const root = document.getElementById('reader-root');
    if (!root) return;
    root.querySelectorAll('.translate-overlay-layer').forEach((layer) => {
      layer.classList.toggle('is-xray-peeking', next);
    });
    let pill = root.querySelector('.translate-xray-pill');
    if (next) {
      if (!pill) {
        pill = document.createElement('div');
        pill.className = 'translate-xray-pill';
        pill.setAttribute('aria-live', 'polite');
        pill.textContent = '透视原图 · 松手恢复译文';
        root.appendChild(pill);
      }
      pill.classList.add('is-visible');
    } else if (pill) {
      pill.classList.remove('is-visible');
    }
  }

  let xraySpaceKeyDown = null;
  let xraySpaceKeyUp = null;
  let xrayBlurHandler = null;
  function ensureXrayKeyboardBindings() {
    if (xraySpaceKeyDown || typeof window === 'undefined') return;
    xraySpaceKeyDown = (e) => {
      if (state.destroyed || e.code !== 'Space' || e.repeat) return;
      const tag = e.target?.tagName?.toLowerCase() || '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
      if (state.mode !== 'translated' && state.mode !== 'bilingual') return;
      e.preventDefault();
      setXrayPeeking(true);
    };
    xraySpaceKeyUp = (e) => {
      if (e.code === 'Space' && state.xrayActive) {
        e.preventDefault();
        setXrayPeeking(false);
      }
    };
    xrayBlurHandler = () => {
      if (state.xrayActive) setXrayPeeking(false);
    };
    window.addEventListener('keydown', xraySpaceKeyDown);
    window.addEventListener('keyup', xraySpaceKeyUp);
    window.addEventListener('blur', xrayBlurHandler);
  }
  ensureXrayKeyboardBindings();

  function setSfxMode(next) {
    if (!['floating', 'overlay', 'hidden'].includes(next)) return;
    state.sfxMode = next;
    try { window.localStorage?.setItem(SFX_MODE_KEY, next); } catch { /* ignore */ }
    ctx.onReRenderOverlays?.();
  }

  function setFontScale(next) {
    const clamped = Math.max(0.8, Math.min(1.4, Math.round((Number(next) || 1.0) * 10) / 10));
    state.fontScale = clamped;
    try { window.localStorage?.setItem(FONT_SCALE_KEY, String(clamped)); } catch { /* ignore */ }
    ctx.onReRenderOverlays?.();
  }

  function estimateBatchCostInfo(pendingCount) {
    const model = String(store.translateConfig?.model || 'gemini-2.5-flash').toLowerCase();
    const inTokens = pendingCount * 1750;
    const outTokens = pendingCount * 420;
    let usdPerPage = null;
    if (model.includes('flash')) usdPerPage = 0.00055;
    else if (model.includes('gemini') && model.includes('pro')) usdPerPage = 0.0042;
    else if (model.includes('4o-mini') || model.includes('gpt-4.1-mini') || model.includes('haiku')) usdPerPage = 0.00045;
    else if (model.includes('gpt-4o') || model.includes('sonnet')) usdPerPage = 0.0058;
    const estUsd = usdPerPage !== null ? pendingCount * usdPerPage : null;
    return {
      model: store.translateConfig?.model || '默认视觉模型',
      inTokens,
      outTokens,
      costText: estUsd !== null
        ? (estUsd < 0.01 ? '约 < $0.01' : `约 $${estUsd.toFixed(3)}`)
        : '按自定义模型费率计费',
    };
  }

  function cycleMode() {
    const order = ['original', 'translated', 'bilingual', 'study'];
    const next = order[(order.indexOf(state.mode) + 1) % order.length];
    setMode(next);
    const labelMap = {
      original: '原图模式',
      translated: '译文叠层模式',
      bilingual: '双语对照模式',
      study: '划词学习模式（原图可选中查词）',
    };
    showToast(labelMap[next], 'info', 1500);
  }

  function collectPrevSummaries(pageIndex) {
    const summaries = [];
    for (let i = Math.max(0, pageIndex - 2); i < pageIndex; i++) {
      const prev = state.cache.get(i);
      if (prev?.page_summary) summaries.push(String(prev.page_summary));
    }
    return summaries;
  }

  function collectPrevDialogues(pageIndex) {
    const turns = [];
    for (let i = Math.max(0, pageIndex - 2); i < pageIndex; i++) {
      const prev = state.cache.get(i);
      if (!prev) continue;
      if (Array.isArray(prev.recent_dialogues) && prev.recent_dialogues.length > 0) {
        for (const d of prev.recent_dialogues) {
          if (d && String(d.translated || '').trim()) {
            turns.push({
              speaker: String(d.speaker || ''),
              original: String(d.original || ''),
              translated: String(d.translated || ''),
            });
          }
        }
      } else if (Array.isArray(prev.bubbles)) {
        for (const b of prev.bubbles) {
          if (
            ['dialogue', 'thought', 'narration'].includes(String(b?.kind || '').toLowerCase())
            && String(b?.translated || '').trim()
          ) {
            turns.push({
              speaker: '',
              original: String(b.original || ''),
              translated: String(b.translated || ''),
            });
          }
        }
      }
    }
    return turns.slice(-8);
  }

  async function translateSinglePage(pageIndex, { force = false } = {}) {
    if (state.destroyed) return null;
    if (force) {
      const prev = state.cache.get(pageIndex);
      if (prev?.page_hash) state.compactedPages.delete(prev.page_hash);
    }
    if (!force && state.cache.has(pageIndex)) {
      return state.cache.get(pageIndex);
    }
    if (!force && state.inflight.has(pageIndex)) {
      return state.inflight.get(pageIndex);
    }

    const workId = ctx.getWorkId?.() || 'default';
    const bookId = ctx.getBookId?.() || '';
    const sourceId = ctx.getSourceId?.() || '';
    const imageUrl = !bookId ? (ctx.getPageUrl?.(pageIndex) || '') : '';

    const payload = {
      work_id: workId,
      prev_summaries: collectPrevSummaries(pageIndex),
      prev_dialogues: collectPrevDialogues(pageIndex),
      force: Boolean(force),
    };
    if (bookId) {
      payload.book_id = bookId;
      payload.page_index = pageIndex;
    } else if (sourceId && imageUrl) {
      payload.source_id = sourceId;
      payload.image_url = imageUrl;
      payload.page_index = pageIndex;
    } else {
      state.errors.set(pageIndex, '当前页缺少可翻译图片源');
      ctx.onStateChange?.();
      return null;
    }

    state.errors.delete(pageIndex);
    const task = (async () => {
      try {
        const result = await api.translatePage(payload);
        if (state.destroyed) return null;
        if (result && typeof result === 'object') {
          state.cache.set(pageIndex, result);
          state.lastFgAt.set(pageIndex, Date.now());
          state.errors.delete(pageIndex);
          syncBatchCounts();
          notifyDrawerProgress();
          // 双语模式下若当前没有选中气泡，自动聚焦第 1 个气泡但不打断用户操作
          ctx.onReRenderOverlays?.();
          ctx.onStateChange?.();
          return result;
        }
        throw new Error('译文返回格式无效');
      } catch (err) {
        if (state.destroyed) return null;
        state.errors.set(pageIndex, err?.message || '翻译失败，请检查模型配置或网络');
        ctx.onStateChange?.();
        return null;
      } finally {
        state.inflight.delete(pageIndex);
        syncTranslatingLiveClass();
        if (!state.destroyed) ctx.onStateChange?.();
      }
    })();

    state.inflight.set(pageIndex, task);
    syncTranslatingLiveClass();
    ctx.onReRenderOverlays?.();
    ctx.onStateChange?.();
    return task;
  }

  // v7.5 U11 · AI 翻译呼吸光环：前台译文生成期间给阅读器根加激活态 class，
  // 模式胶囊/状态胶囊在 translate.css 中以呼吸光环呈现「助理工作态」。
  function syncTranslatingLiveClass() {
    const root = ctx.getReaderRoot?.() || document.getElementById('reader-root');
    if (!root) return;
    root.classList.toggle('is-translating-live', !state.destroyed && state.inflight.size > 0);
  }

  function triggerPrefetch(anchorPage) {
    if (state.destroyed || state.mode === 'original') return;
    const bookId = ctx.getBookId?.() || '';
    if (!bookId) return; // 在线源按需单页请求，避免浪费外部带宽
    if (anchorPage === state.lastPrefetchedPage) return;
    state.lastPrefetchedPage = anchorPage;
    const total = ctx.getTotalPages?.() || 0;
    if (total <= 1) return;
    api.prefetchTranslate({
      work_id: ctx.getWorkId?.() || bookId,
      book_id: bookId,
      current_page: anchorPage,
      total_pages: total,
      direction: 'forward',
      prev_summaries: collectPrevSummaries(anchorPage + 1),
      prev_dialogues: collectPrevDialogues(anchorPage + 1),
    }).catch(() => {
      // 静默预译失败不打扰阅读
    });
  }

  async function ensurePagesTranslated(pageIndices = [], { force = false } = {}) {
    if (state.destroyed) return;
    if (state.mode === 'original' && !force) return;
    const unique = [...new Set(pageIndices.filter((i) => Number.isInteger(i) && i >= 0))];
    if (!unique.length) return;
    await Promise.all(unique.map((idx) => translateSinglePage(idx, { force })));
    if (!state.destroyed && state.mode !== 'original') {
      triggerPrefetch(Math.max(...unique));
    }
  }

  function handleSseDone(payload) {
    if (state.destroyed || !payload) return;
    const workId = ctx.getWorkId?.() || '';
    if (payload.work_id && workId && payload.work_id !== workId) return;
    const pageIndex = Number(payload.page_index);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return;

    const result = payload.result || payload;
    if (result && Array.isArray(result.bubbles)) {
      state.cache.set(pageIndex, result);
      state.errors.delete(pageIndex);
      syncBatchCounts();
      notifyDrawerProgress();
      ctx.onReRenderOverlays?.();
      ctx.onStateChange?.();
      return;
    }

    // 后端 SSE 为轻量通知（仅含 page_hash），收到后按 page_hash 秒拉缓存译文
    if (payload.page_hash) {
      const existing = state.cache.get(pageIndex);
      const recentFg = Date.now() - (state.lastFgAt.get(pageIndex) || 0) < 3000;
      if (!payload.prefetch && (state.inflight.has(pageIndex) || (existing?.page_hash === payload.page_hash && Array.isArray(existing.bubbles) && recentFg))) {
        return;
      }
      const queryWorkId = payload.work_id || workId;
      api.getTranslateCache(payload.page_hash, { workId: queryWorkId, silent: true }).then((cached) => {
        if (state.destroyed || !cached || !Array.isArray(cached.bubbles)) return;
        state.cache.set(pageIndex, cached);
        state.errors.delete(pageIndex);
        syncBatchCounts();
        notifyDrawerProgress();
        ctx.onReRenderOverlays?.();
        ctx.onStateChange?.();
      }).catch(() => {
        // 缓存拉取容错
      });
    }
  }

  function handleSseFailed(payload) {
    if (state.destroyed || !payload) return;
    const workId = ctx.getWorkId?.() || '';
    if (payload.work_id && workId && payload.work_id !== workId) return;
    const pageIndex = Number(payload.page_index);
    if (Number.isInteger(pageIndex) && !state.cache.has(pageIndex)) {
      // 仅对当前可见页展示预译错误，不打扰后台页
      const visible = ctx.getVisiblePages?.() || [];
      if (visible.includes(pageIndex)) {
        state.errors.set(pageIndex, payload.error || '预译失败');
        ctx.onStateChange?.();
      }
    }
  }

  function clearBilingualCard() {
    const root = ctx.getReaderRoot?.();
    root?.querySelector('.bilingual-card')?.remove();
  }

  function selectBubble(pageIndex, bubbleId) {
    state.selected = { pageIndex, bubbleId };
    state.editing = false;
    state.explainExpandedKey = '';
    ctx.onReRenderOverlays?.();
    renderBilingualCard();
  }

  function makeExplainKey(pageIndex, pageHash, bubbleId) {
    const hashPart = String(pageHash || `page_${pageIndex}`);
    return `${hashPart}:${String(bubbleId ?? '')}`;
  }

  function renderExplainSlot(slotEl, { pageIndex, result, bubble, onRetry }) {
    if (!slotEl) return;
    slotEl.replaceChildren();
    const key = makeExplainKey(pageIndex, result?.page_hash, bubble?.id);
    if (state.explainExpandedKey !== key) return;

    if (state.explainLoadingKey === key) {
      const loading = document.createElement('div');
      loading.className = 'bilingual-explain-card is-loading';
      loading.setAttribute('role', 'status');
      loading.setAttribute('aria-live', 'polite');

      const dot = document.createElement('span');
      dot.className = 'translate-pulse-dot';
      dot.setAttribute('aria-hidden', 'true');

      const label = document.createElement('span');
      label.textContent = '正在解析原意、语气与文化梗…';

      loading.append(dot, label);
      slotEl.appendChild(loading);
      return;
    }

    const errMsg = state.explainErrors.get(key);
    if (errMsg) {
      const errBox = document.createElement('div');
      errBox.className = 'bilingual-explain-card is-error';

      const msgEl = document.createElement('div');
      msgEl.className = 'bilingual-explain-error-msg';
      msgEl.textContent = errMsg;

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-secondary btn-sm bilingual-explain-retry';
      retryBtn.textContent = '重试解说';
      retryBtn.addEventListener('click', () => {
        if (typeof onRetry === 'function') onRetry();
      });

      errBox.append(msgEl, retryBtn);
      slotEl.appendChild(errBox);
      return;
    }

    const data = state.explainCache.get(key);
    if (!data) return;

    const panel = document.createElement('div');
    panel.className = 'bilingual-explain-card';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', '双语深度解说');

    const head = document.createElement('div');
    head.className = 'bilingual-explain-head';

    const title = document.createElement('span');
    title.className = 'bilingual-explain-title';
    title.textContent = '词典与语境解说';
    head.appendChild(title);

    const toneText = String(data.tone || '').trim();
    if (toneText) {
      const toneBadge = document.createElement('span');
      toneBadge.className = 'bilingual-explain-tone';
      toneBadge.textContent = toneText;
      head.appendChild(toneBadge);
    }
    panel.appendChild(head);

    const sections = [
      { label: '字面直译', value: String(data.literal || '').trim() },
      { label: '语气与语感', value: String(data.nuance || '').trim() },
      { label: '文化梗 / 注释', value: String(data.cultural_note || '').trim() },
    ];

    let renderedCount = 0;
    for (const sec of sections) {
      if (!sec.value) continue;
      renderedCount += 1;
      const item = document.createElement('div');
      item.className = 'bilingual-explain-section';

      const labelEl = document.createElement('div');
      labelEl.className = 'bilingual-explain-label';
      labelEl.textContent = sec.label;

      const bodyEl = document.createElement('div');
      bodyEl.className = 'bilingual-explain-text';
      bodyEl.textContent = sec.value;

      item.append(labelEl, bodyEl);
      panel.appendChild(item);
    }

    if (renderedCount === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'bilingual-explain-text';
      emptyEl.textContent = '暂无更多补充解说。';
      panel.appendChild(emptyEl);
    }

    slotEl.appendChild(panel);
  }

  function renderBilingualCard() {
    clearBilingualCard();
    if (state.destroyed || state.mode === 'original' || !state.selected) return;
    const root = ctx.getReaderRoot?.();
    if (!root) return;

    const { pageIndex, bubbleId } = state.selected;
    const result = state.cache.get(pageIndex);
    const bubbles = Array.isArray(result?.bubbles) ? result.bubbles : [];
    const idx = bubbles.findIndex((b) => String(b.id) === String(bubbleId));
    if (idx < 0) return;
    const bubble = bubbles[idx];
    const kindText = KIND_LABELS[bubble.kind] || bubble.kind || '对白';
    const visual = resolveBubbleVisualMeta(bubble);
    const styleLabel = renderStyleLabel(visual.renderStyle, visual.patchShape);
    const canManualCompact = !bubble.user_edited
      && !visual.keepOriginal
      && Array.from(String(bubble.translated || '').trim()).length >= 8;
    const explainKey = makeExplainKey(pageIndex, result?.page_hash, bubble.id);
    const isExplainOpen = state.explainExpandedKey === explainKey;
    const canExplain = Boolean(String(bubble.original || '').trim() || String(bubble.translated || '').trim());

    const card = document.createElement('div');
    card.className = 'bilingual-card';
    card.setAttribute('role', 'region');
    card.setAttribute('aria-label', '双语气泡对照');

    card.innerHTML = `
      <div class="bilingual-head">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span class="badge badge-accent">#${idx + 1} / ${bubbles.length}</span>
          <span class="badge badge-neutral">${esc(kindText)}</span>
          <span class="badge badge-neutral">${esc(styleLabel)}</span>
          ${bubble.compacted ? '<span class="badge badge-accent">已精简</span>' : ''}
          ${bubble.user_edited ? '<span class="badge badge-green">已微调</span>' : ''}
          <span class="text-muted" style="font-size:11px;">第 ${pageIndex + 1} 页</span>
        </div>
        <div style="display:flex;align-items:center;gap:2px;">
          <button type="button" class="icon-btn" data-bi="prev" ${idx <= 0 ? 'disabled' : ''} aria-label="上一气泡">${iconHtml('chevron-left', 'icon-sm')}</button>
          <button type="button" class="icon-btn" data-bi="next" ${idx >= bubbles.length - 1 ? 'disabled' : ''} aria-label="下一气泡">${iconHtml('chevron-right', 'icon-sm')}</button>
          <button type="button" class="icon-btn" data-bi="close" aria-label="关闭对照卡">${iconHtml('close', 'icon-sm')}</button>
        </div>
      </div>

      ${bubble.original ? `<div class="bilingual-original"><strong style="font-size:11px;color:var(--ink-3);margin-right:6px;">原文</strong>${esc(bubble.original)}</div>` : ''}

      ${state.editing ? `
        <div class="field-group" style="margin-bottom:8px;">
          <textarea id="bi-edit-translated" class="textarea" style="min-height:68px;" placeholder="修改译文">${esc(bubble.translated || '')}</textarea>
        </div>
        <div class="field-group" style="margin-bottom:10px;">
          <input id="bi-edit-notes" class="input" type="text" value="${esc(bubble.notes || '')}" placeholder="语境注释（可选）" style="min-height:38px;" />
        </div>
        <div class="bilingual-actions">
          <button type="button" class="btn btn-primary btn-sm" data-bi="save-edit">保存修改</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bi="cancel-edit">取消</button>
        </div>
      ` : `
        <div class="bilingual-translated">${esc(bubble.translated || '（无译文）')}</div>
        ${bubble.notes ? `<div class="bilingual-notes">注释：${esc(bubble.notes)}</div>` : ''}
        <div class="bilingual-actions">
          ${canExplain ? `
            <button type="button" class="btn btn-secondary btn-sm bilingual-explain-btn ${isExplainOpen ? 'is-active' : ''}" data-bi="explain" aria-expanded="${isExplainOpen}">
              ${iconHtml('sparkles', 'icon-sm')}<span>${isExplainOpen ? '收起解说' : '解说梗/原意'}</span>
            </button>
          ` : ''}
          <button type="button" class="btn btn-secondary btn-sm" data-bi="edit">
            ${iconHtml('edit', 'icon-sm')}<span>微调译文</span>
          </button>
          <button type="button" class="btn btn-secondary btn-sm" data-bi="toggle-keep">
            ${iconHtml(visual.keepOriginal ? 'eye' : 'eye-off', 'icon-sm')}<span>${visual.keepOriginal ? '恢复覆盖译文' : '保留原图'}</span>
          </button>
          ${canManualCompact ? `
            <button type="button" class="btn btn-secondary btn-sm" data-bi="compact-one">
              ${iconHtml('sparkles', 'icon-sm')}<span>精简此句</span>
            </button>
          ` : ''}
          ${bubble.original ? `
            <button type="button" class="btn btn-secondary btn-sm" data-bi="lock-term">
              ${iconHtml('lock', 'icon-sm')}<span>锁定到术语表</span>
            </button>
          ` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-bi="open-glossary">
            ${iconHtml('glossary', 'icon-sm')}<span>术语表</span>
          </button>
          <button type="button" class="btn btn-ghost btn-sm" data-bi="open-characters">
            ${iconHtml('users', 'icon-sm')}<span>角色人设</span>
          </button>
        </div>
        <div class="bilingual-explain-slot" data-explain-slot></div>
      `}
    `;

    // 阻止冒泡到阅读画布，避免误翻页或隐藏顶栏
    card.addEventListener('click', (e) => e.stopPropagation());
    card.addEventListener('pointerdown', (e) => e.stopPropagation());

    card.querySelector('[data-bi="close"]')?.addEventListener('click', () => {
      state.selected = null;
      state.editing = false;
      clearBilingualCard();
      ctx.onReRenderOverlays?.();
    });

    card.querySelector('[data-bi="prev"]')?.addEventListener('click', () => {
      if (idx > 0) selectBubble(pageIndex, bubbles[idx - 1].id);
    });

    card.querySelector('[data-bi="next"]')?.addEventListener('click', () => {
      if (idx < bubbles.length - 1) selectBubble(pageIndex, bubbles[idx + 1].id);
    });

    card.querySelector('[data-bi="edit"]')?.addEventListener('click', () => {
      state.editing = true;
      renderBilingualCard();
    });

    card.querySelector('[data-bi="cancel-edit"]')?.addEventListener('click', () => {
      state.editing = false;
      renderBilingualCard();
    });

    card.querySelector('[data-bi="save-edit"]')?.addEventListener('click', async () => {
      const nextTranslated = card.querySelector('#bi-edit-translated').value.trim();
      const nextNotes = card.querySelector('#bi-edit-notes').value.trim();
      if (!nextTranslated) {
        showToast('译文不能为空', 'error');
        return;
      }
      const updated = await api.updateBubble(result.page_hash, bubble.id, {
        work_id: ctx.getWorkId?.() || undefined,
        translated: nextTranslated,
        notes: nextNotes,
      });
      if (updated && Array.isArray(updated.bubbles)) {
        state.cache.set(pageIndex, updated);
      } else {
        bubble.translated = nextTranslated;
        bubble.notes = nextNotes;
        bubble.user_edited = true;
      }
      state.editing = false;
      bridge.haptic('success');
      showToast('已保存气泡译文微调', 'success');
      ctx.onReRenderOverlays?.();
      renderBilingualCard();
    });

    card.querySelector('[data-bi="lock-term"]')?.addEventListener('click', async () => {
      const workId = ctx.getWorkId?.() || 'default';
      openModal({
        title: '锁定到本书术语表',
        bodyHtml: `
          <p class="text-muted" style="margin:0 0 12px;font-size:13px;">可截取其中的专有名词或人名片段后锁定，后续页翻译将严格一致。</p>
          <div class="field-group">
            <label class="field-label" for="lock-term-src">原文词条</label>
            <input id="lock-term-src" class="input" type="text" value="${esc(bubble.original || '')}" />
          </div>
          <div class="field-group">
            <label class="field-label" for="lock-term-dst">锁定译文</label>
            <input id="lock-term-dst" class="input" type="text" value="${esc(bubble.translated || '')}" />
          </div>
          <div class="field-group" style="margin-bottom:0;">
            <label class="field-label" for="lock-term-note">备注（可选）</label>
            <input id="lock-term-note" class="input" type="text" value="${esc(bubble.notes || '')}" placeholder="如：主角名 / 必杀技" />
          </div>
        `,
        footerHtml: `
          <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
          <button type="button" class="btn btn-primary" id="lock-term-save">锁定并保存</button>
        `,
        onMount: (panel, close) => {
          panel.querySelector('#lock-term-save')?.addEventListener('click', async () => {
            const source = panel.querySelector('#lock-term-src').value.trim();
            const target = panel.querySelector('#lock-term-dst').value.trim();
            const note = panel.querySelector('#lock-term-note').value.trim();
            if (!source || !target) {
              showToast('请填写原文与译文', 'error');
              return;
            }
            let current = [];
            try {
              current = normalizeGlossaryList(await api.getGlossary(workId));
            } catch {
              current = [];
            }
            const nextList = current.filter((e) => String(e.source || '').trim() !== source);
            nextList.unshift({ source, target, note, locked: true });
            await api.putGlossary(workId, nextList);
            close();
            bridge.haptic('success');
            showToast(`已锁定术语：${source} → ${target}`, 'success');
          });
        },
      });
    });

    card.querySelector('[data-bi="toggle-keep"]')?.addEventListener('click', async () => {
      const nextKeep = !visual.keepOriginal;
      const updated = await api.updateBubble(result.page_hash, bubble.id, {
        work_id: ctx.getWorkId?.() || undefined,
        keep_original: nextKeep,
      });
      if (updated && Array.isArray(updated.bubbles)) {
        state.cache.set(pageIndex, updated);
      } else {
        if (nextKeep) {
          if (bubble.render_style && bubble.render_style !== 'keep_original') {
            bubble.prev_render_style = bubble.render_style;
          }
          bubble.keep_original = true;
          bubble.render_style = 'keep_original';
        } else {
          bubble.keep_original = false;
          bubble.render_style = bubble.prev_render_style || 'soft_patch';
        }
        bubble.keep_original_overridden = true;
      }
      bridge.haptic('light');
      showToast(nextKeep ? '该气泡已切回保留原图' : '已恢复译文覆盖', 'info', 1600);
      ctx.onReRenderOverlays?.();
      renderBilingualCard();
    });

    card.querySelector('[data-bi="compact-one"]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const currentChars = Array.from(String(bubble.translated || '').trim()).length;
      const targetMax = Math.max(4, Math.floor(currentChars * 0.65));
      btn.disabled = true;
      try {
        const updated = await api.compactBubbles({
          work_id: ctx.getWorkId?.() || 'default',
          page_hash: result.page_hash,
          items: [{
            id: bubble.id,
            original: String(bubble.original || ''),
            translated: String(bubble.translated || ''),
            direction: bubble.direction === 'vertical' ? 'vertical' : 'horizontal',
            target_max_chars: targetMax,
          }],
        }, { silent: false });
        if (updated && Array.isArray(updated.bubbles)) {
          state.cache.set(pageIndex, updated);
          bridge.haptic('success');
          showToast('已纯文本精简该气泡译文', 'success', 1800);
          ctx.onReRenderOverlays?.();
          renderBilingualCard();
        }
      } catch {
        // 错误已由全局 api 提示
      } finally {
        btn.disabled = false;
      }
    });

    card.querySelector('[data-bi="open-glossary"]')?.addEventListener('click', () => {
      openGlossaryDrawer(ctx.getWorkId?.(), ctx.getTitle?.(), {
        suggestedEntries: result?.suggested_glossary || [],
      });
    });

    card.querySelector('[data-bi="open-characters"]')?.addEventListener('click', () => {
      openCharactersDrawer(ctx.getWorkId?.(), ctx.getTitle?.(), {
        suggestedCharacters: result?.suggested_characters || [],
      });
    });

    const explainSlot = card.querySelector('[data-explain-slot]');
    const runExplainRequest = async ({ force = false } = {}) => {
      state.explainExpandedKey = explainKey;
      const explainBtn = card.querySelector('[data-bi="explain"]');
      if (explainBtn) {
        explainBtn.classList.add('is-active');
        explainBtn.setAttribute('aria-expanded', 'true');
        const labelSpan = explainBtn.querySelector('span');
        if (labelSpan) labelSpan.textContent = '收起解说';
      }

      if (!force && state.explainCache.has(explainKey)) {
        state.explainErrors.delete(explainKey);
        renderExplainSlot(explainSlot, { pageIndex, result, bubble, onRetry: () => runExplainRequest({ force: true }) });
        return;
      }

      if (state.explainLoadingKey === explainKey) return;
      state.explainLoadingKey = explainKey;
      state.explainErrors.delete(explainKey);
      renderExplainSlot(explainSlot, { pageIndex, result, bubble, onRetry: () => runExplainRequest({ force: true }) });

      try {
        const res = await api.explainBubble({
          work_id: ctx.getWorkId?.() || 'default',
          page_hash: String(result?.page_hash || ''),
          bubble_id: String(bubble.id),
          original: String(bubble.original || ''),
          translated: String(bubble.translated || ''),
          context: String(result?.page_summary || ''),
        }, { silent: true });
        if (state.destroyed) return;
        if (res && typeof res === 'object') {
          state.explainCache.set(explainKey, {
            literal: String(res.literal || ''),
            nuance: String(res.nuance || ''),
            cultural_note: String(res.cultural_note || ''),
            tone: String(res.tone || ''),
          });
          state.explainErrors.delete(explainKey);
        } else {
          state.explainErrors.set(explainKey, '解说返回格式无效，请稍后重试');
        }
      } catch (err) {
        if (state.destroyed) return;
        state.explainErrors.set(explainKey, err?.message || '解说请求失败，请检查模型配置或网络');
      } finally {
        if (state.explainLoadingKey === explainKey) {
          state.explainLoadingKey = '';
        }
        if (!state.destroyed && card.isConnected) {
          renderExplainSlot(explainSlot, { pageIndex, result, bubble, onRetry: () => runExplainRequest({ force: true }) });
        }
      }
    };

    card.querySelector('[data-bi="explain"]')?.addEventListener('click', () => {
      bridge.haptic('light');
      if (state.explainExpandedKey === explainKey && state.explainLoadingKey !== explainKey) {
        state.explainExpandedKey = '';
        const explainBtn = card.querySelector('[data-bi="explain"]');
        if (explainBtn) {
          explainBtn.classList.remove('is-active');
          explainBtn.setAttribute('aria-expanded', 'false');
          const labelSpan = explainBtn.querySelector('span');
          if (labelSpan) labelSpan.textContent = '解说梗/原意';
        }
        renderExplainSlot(explainSlot, { pageIndex, result, bubble, onRetry: () => runExplainRequest({ force: true }) });
        return;
      }
      runExplainRequest();
    });

    if (explainSlot && isExplainOpen) {
      renderExplainSlot(explainSlot, { pageIndex, result, bubble, onRetry: () => runExplainRequest({ force: true }) });
    }

    root.appendChild(card);
  }

  /**
   * 溢出气泡自动纯文本精简重译（绝不重传图片、不覆盖人工编辑、每页每缓存哈希至多触发一次）
   */
  function scheduleAutoCompact(pageIndex, result, overflowItems) {
    if (state.destroyed || !result?.page_hash || !overflowItems.length) return;
    if (store.translateConfig?.auto_compact_overflow === false) return;
    const pageHash = result.page_hash;
    if (state.compactedPages.has(pageHash) || state.compactingPages.has(pageHash)) return;

    const prevTimer = state.compactTimers.get(pageHash);
    if (prevTimer) clearTimeout(prevTimer);

    const timer = setTimeout(async () => {
      state.compactTimers.delete(pageHash);
      if (state.destroyed || state.compactedPages.has(pageHash) || state.compactingPages.has(pageHash)) {
        return;
      }
      state.compactedPages.add(pageHash);
      state.compactingPages.add(pageHash);
      ctx.onStateChange?.();
      try {
        const updated = await api.compactBubbles({
          work_id: ctx.getWorkId?.() || 'default',
          page_hash: pageHash,
          items: overflowItems,
        });
        if (!state.destroyed && updated && Array.isArray(updated.bubbles)) {
          state.cache.set(pageIndex, updated);
          ctx.onReRenderOverlays?.();
          if (state.selected && state.selected.pageIndex === pageIndex) {
            renderBilingualCard();
          }
        }
      } catch {
        // 自动精简失败静默保留原译文，不打扰阅读
      } finally {
        state.compactingPages.delete(pageHash);
        if (!state.destroyed) ctx.onStateChange?.();
      }
    }, 180);

    state.compactTimers.set(pageHash, timer);
  }

  /**
   * 将当前页翻译气泡无损叠加到 .page-media-frame（不改写原图）
   */
  function renderOverlayInto(frameEl, pageIndex) {
    if (!frameEl) return;
    const prevObs = state.resizeObservers.get(frameEl);
    if (prevObs) {
      prevObs.disconnect();
      state.resizeObservers.delete(frameEl);
    }
    frameEl.querySelector('.translate-overlay-layer')?.remove();
    frameEl.querySelector('.translate-page-loading-badge')?.remove();
    frameEl.querySelector('.translate-region-stage')?.remove();

    if (state.destroyed) return;
    ensureRootDelegation();
    const isRegionActive = state.regionSelect.active;
    if (state.mode === 'original' && !isRegionActive) return;
    const result = state.cache.get(pageIndex);
    if (!result || !Array.isArray(result.bubbles) || result.bubbles.length === 0) {
      // 单页翻译进行中：仅在右上角呈现克制呼吸角标，绝不遮挡或闪烁原图
      if (state.inflight.has(pageIndex)) {
        const badge = document.createElement('div');
        badge.className = 'translate-page-loading-badge';
        badge.setAttribute('aria-hidden', 'true');
        badge.innerHTML = '<span class="translate-pulse-dot"></span><span>翻译中</span>';
        frameEl.appendChild(badge);
      }
      if (isRegionActive) {
        mountRegionSelectStage(frameEl, pageIndex);
      }
      return;
    }

    const versionKey = `${result.page_hash || 'p'}:${state.mode}:${result.bubbles.length}`;
    const shouldFadeIn = state.animatedPages.get(pageIndex) !== versionKey;
    if (shouldFadeIn) {
      state.animatedPages.set(pageIndex, versionKey);
    }

    const layer = document.createElement('div');
    layer.className = [
      'translate-overlay-layer',
      state.mode === 'bilingual' ? 'mode-bilingual' : '',
      state.mode === 'study' ? 'mode-study' : '',
      state.xrayActive ? 'is-xray-peeking' : '',
      shouldFadeIn ? 'is-entering' : '',
    ].filter(Boolean).join(' ');

    const bubbleEntries = [];

    result.bubbles.forEach((b, idx) => {
      const box = Array.isArray(b.box_2d) && b.box_2d.length === 4 ? b.box_2d : null;
      if (!box) return;
      const ymin = Math.max(0, Math.min(995, Number(box[0]) || 0));
      const xmin = Math.max(0, Math.min(995, Number(box[1]) || 0));
      const ymax = Math.max(ymin + 5, Math.min(1000, Number(box[2]) || ymin + 40));
      const xmax = Math.max(xmin + 5, Math.min(1000, Number(box[3]) || xmin + 40));

      const topPct = ymin / 10;
      const leftPct = xmin / 10;
      const heightPct = (ymax - ymin) / 10;
      const widthPct = (xmax - xmin) / 10;

      const visual = resolveBubbleVisualMeta(b);
      const isSfx = visual.kind === 'sfx';
      if (isSfx && state.sfxMode === 'hidden' && state.mode !== 'study') {
        return;
      }
      const effectiveRenderStyle = (isSfx && state.sfxMode === 'floating' && !visual.keepOriginal)
        ? 'floating_note'
        : visual.renderStyle;

      const isVertical = effectiveRenderStyle === 'floating_note'
        ? false
        : (
          b.direction === 'vertical'
          || (b.direction !== 'horizontal' && (ymax - ymin) > (xmax - xmin) * 1.45)
        );
      const isSelected = state.selected
        && state.selected.pageIndex === pageIndex
        && String(state.selected.bubbleId) === String(b.id);

      const kindCls = b.kind ? `kind-${String(b.kind).replace(/[^a-z0-9_-]/gi, '')}` : '';
      const emotionCls = ['shout', 'scream', 'exclamation'].includes(visual.kind)
        ? 'translate-bubble--shout'
        : (['whisper', 'thought', 'aside'].includes(visual.kind)
          ? 'translate-bubble--whisper'
          : (['narration', 'caption'].includes(visual.kind) ? 'translate-bubble--narration' : ''));
      const styleCls = `style-${effectiveRenderStyle}`;
      const shapeCls = effectiveRenderStyle === 'soft_patch'
        ? (visual.patchShape === 'ellipse' ? 'patch-ellipse' : 'patch-rounded')
        : '';

      const isStudy = state.mode === 'study';
      const el = document.createElement(isStudy ? 'div' : 'button');
      if (!isStudy) el.type = 'button';
      el.className = [
        'translate-bubble',
        isVertical ? 'is-vertical' : '',
        kindCls,
        emotionCls,
        styleCls,
        shapeCls,
        isStudy ? 'mode-study-bubble' : '',
        visual.bgIsDark ? 'is-dark-bg' : '',
        visual.keepOriginal ? 'is-keep-original' : '',
        isSelected ? 'is-selected' : '',
      ].filter(Boolean).join(' ');
      el.style.top = `${topPct}%`;
      el.style.left = `${leftPct}%`;
      el.style.width = `${widthPct}%`;
      el.style.height = `${heightPct}%`;

      if (state.mode === 'translated') {
        if (effectiveRenderStyle === 'soft_patch') {
          el.style.background = hexToRgba(visual.bgColor, 0.96);
          el.style.color = visual.textColor;
          el.style.boxShadow = visual.softShadow;
        } else if (effectiveRenderStyle === 'outlined_text') {
          el.style.background = 'transparent';
          el.style.color = visual.textColor;
          el.style.setProperty('--bubble-stroke-color', visual.strokeColor);
          el.style.setProperty('--bubble-halo-color', visual.haloColor);
        } else if (effectiveRenderStyle === 'floating_note' || effectiveRenderStyle === 'keep_original') {
          el.style.background = 'transparent';
        }
      }

      el.setAttribute('aria-label', `气泡 ${idx + 1}：${b.translated || b.original || ''}`);
      if (isStudy) {
        const origHtml = isVertical
          ? formatVerticalTextHtml(b.original || b.translated || '', esc)
          : formatHorizontalTextHtml(b.original || b.translated || '', esc);
        el.innerHTML = `<span class="translate-study-text">${origHtml}</span>`;
      } else if (state.mode === 'bilingual') {
        el.innerHTML = `<span class="translate-bubble-badge">${idx + 1}</span>`;
      } else if (effectiveRenderStyle === 'keep_original') {
        el.innerHTML = '<span class="translate-keep-dot" aria-hidden="true"></span>';
      } else if (effectiveRenderStyle === 'floating_note') {
        el.innerHTML = `<span class="translate-floating-pill">${formatHorizontalTextHtml(b.translated || '', esc)}</span>`;
      } else {
        const html = isVertical
          ? formatVerticalTextHtml(b.translated || '', esc)
          : formatHorizontalTextHtml(b.translated || '', esc);
        el.innerHTML = `<span class="translate-bubble-text">${html}</span>`;
      }

      // 180ms 按住气泡触发 0ms X 光透视原图（与画布 420ms 放大镜严格分层，短按仍开双语卡）
      let holdTimer = null;
      let holdStartX = 0;
      let holdStartY = 0;
      let triggeredXray = false;
      if (!isStudy) {
        el.addEventListener('pointerdown', (e) => {
          if (e.button && e.button !== 0) return;
          holdStartX = e.clientX;
          holdStartY = e.clientY;
          triggeredXray = false;
          clearTimeout(holdTimer);
          holdTimer = setTimeout(() => {
            triggeredXray = true;
            setXrayPeeking(true);
            bridge.haptic('light');
          }, 180);
        });
        el.addEventListener('pointermove', (e) => {
          if (holdTimer && Math.hypot(e.clientX - holdStartX, e.clientY - holdStartY) > 8) {
            clearTimeout(holdTimer);
            holdTimer = null;
          }
        });
        const releaseHold = () => {
          clearTimeout(holdTimer);
          holdTimer = null;
          if (triggeredXray) {
            setXrayPeeking(false);
          }
        };
        el.addEventListener('pointerup', releaseHold);
        el.addEventListener('pointercancel', releaseHold);
        el.addEventListener('pointerleave', releaseHold);
      }

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (triggeredXray) {
          triggeredXray = false;
          return;
        }
        if (isStudy && window.getSelection?.()?.toString?.().trim()) {
          return;
        }
        selectBubble(pageIndex, b.id);
      });

      layer.appendChild(el);
      if (state.mode === 'translated' && effectiveRenderStyle !== 'keep_original') {
        bubbleEntries.push({
          el,
          bubble: b,
          isVertical,
          renderStyle: effectiveRenderStyle,
          isStudy: false,
        });
      } else if (isStudy) {
        bubbleEntries.push({
          el,
          bubble: { ...b, translated: String(b.original || b.translated || '') },
          isVertical,
          renderStyle: 'soft_patch',
          isStudy: true,
        });
      }
    });

    frameEl.appendChild(layer);
    if (isRegionActive) {
      mountRegionSelectStage(frameEl, pageIndex);
    }

    if (bubbleEntries.length > 0) {
      const refitAll = () => {
        const overflowItems = [];
        for (const item of bubbleEntries) {
          const fit = fitBubbleLayout(item.el, item.bubble, {
            isVertical: item.isVertical,
            renderStyle: item.renderStyle,
            fontScale: item.isStudy ? 1.0 : state.fontScale,
          });
          if (!item.isStudy && fit.needsCompact) {
            overflowItems.push({
              id: item.bubble.id,
              original: String(item.bubble.original || ''),
              translated: String(item.bubble.translated || ''),
              direction: item.isVertical ? 'vertical' : 'horizontal',
              target_max_chars: fit.recommendedMaxChars,
            });
          }
        }
        if (overflowItems.length > 0) {
          scheduleAutoCompact(pageIndex, result, overflowItems);
        }
      };
      requestAnimationFrame(refitAll);
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(refitAll);
        ro.observe(frameEl);
        state.resizeObservers.set(frameEl, ro);
      }
    }
  }

  function renderModePillHtml() {
    ensureRootDelegation();
    const items = [
      { id: 'original', label: '原图' },
      { id: 'translated', label: '译文' },
      { id: 'bilingual', label: '双语' },
      { id: 'study', label: '划词' },
    ];
    const regionActive = state.regionSelect.active;
    return `
      <div class="translate-mode-pill" role="tablist" aria-label="翻译显示模式">
        ${items.map((it) => `
          <button type="button"
                  class="translate-mode-btn ${state.mode === it.id ? 'active' : ''}"
                  data-tr-mode="${it.id}"
                  role="tab"
                  aria-selected="${state.mode === it.id}">
            ${it.label}
          </button>
        `).join('')}
        <span class="translate-mode-divider" aria-hidden="true"></span>
        <button type="button"
                class="translate-mode-btn translate-region-btn ${regionActive ? 'active is-region-active' : ''}"
                data-tr-region-toggle
                aria-pressed="${regionActive}"
                aria-label="${regionActive ? '退出框选补译' : '框选补译'}"
                title="${regionActive ? '退出框选补译' : '框选漏译区域精准补译'}">
          ${iconHtml('crop', 'icon-sm')}<span class="translate-region-btn-label">框选补译</span>
        </button>
      </div>
    `;
  }

  function renderStatusPillHtml() {
    if (state.regionSelect.submitting) {
      return `
        <div class="translate-status-pill is-loading" role="status" aria-live="polite">
          <span class="translate-pulse-dot" aria-hidden="true"></span>
          <span>正在精准补译所选区域…</span>
        </div>
      `;
    }
    if (state.regionSelect.active) {
      return `
        <button type="button" class="translate-status-pill is-region-tip" data-tr-region-cancel>
          ${iconHtml('crop', 'icon-sm')}
          <span>拖动框选漏译区域 · 点击取消</span>
        </button>
      `;
    }
    if (state.mode === 'original') return '';
    const visible = ctx.getVisiblePages?.() || [];
    if (!visible.length) return '';

    const loadingPages = visible.filter((p) => state.inflight.has(p));
    if (loadingPages.length > 0) {
      return `
        <div class="translate-status-pill is-loading" role="status" aria-live="polite">
          <span class="translate-pulse-dot" aria-hidden="true"></span>
          <span>第 ${loadingPages.map((p) => p + 1).join('-')} 页译文生成中…</span>
        </div>
      `;
    }

    const errPage = visible.find((p) => state.errors.has(p));
    if (errPage !== undefined) {
      const msg = state.errors.get(errPage);
      return `
        <button type="button" class="translate-status-pill is-error" data-tr-retry="${errPage}">
          ${iconHtml('alert', 'icon-sm')}
          <span>${esc(msg)}（轻点重试）</span>
        </button>
      `;
    }

    const cachedResults = visible.map((p) => state.cache.get(p)).filter(Boolean);
    const compacting = cachedResults.some((r) => r.page_hash && state.compactingPages.has(r.page_hash));
    if (compacting) {
      return `
        <div class="translate-status-pill is-loading" role="status" aria-live="polite">
          <span class="translate-pulse-dot" aria-hidden="true"></span>
          <span>正在精简溢出气泡（纯文本低耗）…</span>
        </div>
      `;
    }
    if (cachedResults.length > 0) {
      const totalBubbles = cachedResults.reduce((acc, r) => acc + (r.bubbles?.length || 0), 0);
      const fromCache = cachedResults.every((r) => r.from_cache);
      if (totalBubbles === 0) {
        return `<div class="translate-status-pill">本页未检出文字气泡</div>`;
      }
      if (state.mode === 'bilingual' && !state.selected) {
        return `<div class="translate-status-pill">轻点任意高亮气泡查看原文与双语对照（共 ${totalBubbles} 处）</div>`;
      }
      if (fromCache) {
        return `<div class="translate-status-pill is-cached">${iconHtml('sparkles', 'icon-sm')}<span>缓存命中 · ${totalBubbles} 处译文</span></div>`;
      }
    }
    return '';
  }

  function openTranslateDrawer() {
    const visible = ctx.getVisiblePages?.() || [0];
    const currentPage = visible[0] ?? 0;
    const result = state.cache.get(currentPage) || null;
    const total = ctx.getTotalPages?.() || 0;
    const suggested = Array.isArray(result?.suggested_glossary) ? result.suggested_glossary : [];
    const suggestedChars = Array.isArray(result?.suggested_characters) ? result.suggested_characters : [];
    const keepOrigCount = Array.isArray(result?.bubbles)
      ? result.bubbles.filter((b) => b.keep_original || b.render_style === 'keep_original').length
      : 0;
    const activeStylePreset = normalizeStylePreset(store.translateConfig?.style_preset);

    const renderBatchSectionHtml = () => {
      syncBatchCounts();
      const bp = state.batchPrefetch;
      const totalPages = bp.total || total || 0;
      const donePages = Math.min(totalPages, bp.completed || 0);
      const pct = totalPages > 0 ? Math.round((donePages / totalPages) * 100) : 0;
      const statusTextMap = {
        idle: donePages > 0 && donePages >= totalPages && totalPages > 0 ? '本章已全部缓存' : '整章后台预译就绪',
        running: bp.currentPage >= 0 ? `正在后台预译第 ${bp.currentPage + 1} 页…` : '正在后台预译…',
        paused: '已暂停后台预译',
        completed: '整章后台预译已完成',
        cancelled: '已取消后台预译',
      };
      const statusText = statusTextMap[bp.status] || statusTextMap.idle;
      const fillCls = bp.status === 'paused'
        ? 'is-paused'
        : (bp.status === 'completed' || (totalPages > 0 && donePages >= totalPages) ? 'is-done' : '');

      const pendingPages = Math.max(0, totalPages - donePages);
      const costEst = estimateBatchCostInfo(pendingPages);

      return `
        <div class="tr-batch-head">
          <span class="tr-batch-status">
            ${bp.status === 'running' ? '<span class="translate-pulse-dot" aria-hidden="true"></span>' : ''}
            <span>${esc(statusText)}</span>
          </span>
          <span class="tr-batch-count">${donePages} / ${totalPages || '?'} 页（${pct}%）${bp.failed > 0 ? ` · 失败 ${bp.failed}` : ''}</span>
        </div>
        <div class="tr-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${totalPages}" aria-valuenow="${donePages}">
          <div class="tr-progress-fill ${fillCls}" style="width:${pct}%;"></div>
        </div>
        ${state.batchConfirmOpen && bp.status !== 'running' && bp.status !== 'paused' && pendingPages > 0 ? `
          <div class="tr-cost-card" id="tr-cost-confirm-card">
            <div class="tr-cost-title">预译用量与费用预估（${esc(costEst.model)}）</div>
            <div class="tr-cost-meta">
              待译 <strong>${pendingPages}</strong> 页（已跳过 <strong>${donePages}</strong> 页本地缓存）· 约 ${(costEst.inTokens / 1000).toFixed(1)}K 输入 + ${(costEst.outTokens / 1000).toFixed(1)}K 输出 tokens · <strong>${esc(costEst.costText)}</strong>
            </div>
            <div class="tr-cost-hint">已启用作品术语表与语境前缀复用，连续翻页可享 Prompt Cache 省费。</div>
            <div class="tr-cost-actions">
              ${pendingPages > 10 ? `<button type="button" class="btn btn-secondary btn-sm" id="tr-confirm-next10">仅预译下 10 页</button>` : ''}
              <button type="button" class="btn btn-primary btn-sm" id="tr-confirm-all">确认翻译整章（${pendingPages} 页）</button>
              <button type="button" class="btn btn-ghost btn-sm" id="tr-confirm-cancel">取消</button>
            </div>
          </div>
        ` : `
          <div class="tr-batch-actions">
            <span class="text-muted" style="font-size:11px;">后台顺序预译整章并写入本地缓存，翻页时零延迟呈现。</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${bp.status === 'running' ? `
                <button type="button" class="btn btn-secondary btn-sm" id="tr-batch-pause">暂停</button>
                <button type="button" class="btn btn-ghost btn-sm" id="tr-batch-cancel" style="color:var(--red);">取消</button>
              ` : bp.status === 'paused' ? `
                <button type="button" class="btn btn-primary btn-sm" id="tr-batch-resume">继续</button>
                <button type="button" class="btn btn-ghost btn-sm" id="tr-batch-cancel" style="color:var(--red);">取消</button>
              ` : `
                <button type="button" class="btn btn-secondary btn-sm" id="tr-prefetch-chapter">
                  ${iconHtml('sparkles', 'icon-sm')}<span>${donePages > 0 && donePages < totalPages ? `预译剩余 ${totalPages - donePages} 页` : '开始整章预译'}</span>
                </button>
              `}
            </div>
          </div>
        `}
      `;
    };

    openModal({
      title: 'AI 多模态翻译与术语',
      sheet: true,
      wide: true,
      bodyHtml: `
        <div class="pop-section">
          <div class="pop-row" style="flex-wrap:wrap;">
            <span class="pop-label">叠层显示模式（快捷键 T · 长按气泡/按住空格透视原图）</span>
            <div class="segmented" id="tr-drawer-mode">
              <button type="button" class="segmented-item ${state.mode === 'original' ? 'active' : ''}" data-mode="original">原图</button>
              <button type="button" class="segmented-item ${state.mode === 'translated' ? 'active' : ''}" data-mode="translated">译文</button>
              <button type="button" class="segmented-item ${state.mode === 'bilingual' ? 'active' : ''}" data-mode="bilingual">双语</button>
              <button type="button" class="segmented-item ${state.mode === 'study' ? 'active' : ''}" data-mode="study">划词</button>
            </div>
          </div>
          <p class="text-muted" style="margin:0;font-size:12px;">
            译文采用柔边自适应补丁无损叠加；切换「划词」即可零配置开启 Mokuro 式透明原文层，长按直接调用系统词典或 Yomitan 查词。
          </p>
          <div class="pop-row" style="margin-top:8px;flex-wrap:wrap;">
            <span class="pop-label">拟声词（SFX）显示</span>
            <div class="segmented" id="tr-sfx-mode-seg" role="radiogroup" aria-label="拟声词显示策略">
              <button type="button" class="segmented-item ${state.sfxMode === 'floating' ? 'active' : ''}" data-sfx-mode="floating">浮签不遮画</button>
              <button type="button" class="segmented-item ${state.sfxMode === 'overlay' ? 'active' : ''}" data-sfx-mode="overlay">覆写译文</button>
              <button type="button" class="segmented-item ${state.sfxMode === 'hidden' ? 'active' : ''}" data-sfx-mode="hidden">隐藏</button>
            </div>
          </div>
          <div class="pop-row" style="margin-top:6px;">
            <span class="pop-label">译文字号微调（零重调实时重排）</span>
            <div class="segmented" id="tr-font-scale-seg">
              <button type="button" class="segmented-item" id="tr-font-dec" aria-label="减小译文字号">A−</button>
              <button type="button" class="segmented-item active" id="tr-font-reset" title="点击复位 100%">${Math.round(state.fontScale * 100)}%</button>
              <button type="button" class="segmented-item" id="tr-font-inc" aria-label="增大译文字号">A+</button>
            </div>
          </div>
        </div>

        <div class="pop-section">
          <div class="pop-label" style="margin-bottom:8px;">AI 翻译文风预设</div>
          <div class="tr-style-preset-grid is-compact" id="tr-drawer-style-preset" role="radiogroup" aria-label="AI 翻译文风预设">
            ${STYLE_PRESETS.map((preset) => `
              <button type="button"
                      class="tr-style-preset-btn ${activeStylePreset === preset.id ? 'active' : ''}"
                      data-style-preset="${preset.id}"
                      role="radio"
                      aria-checked="${activeStylePreset === preset.id}">
                <span class="tr-style-preset-name">${esc(preset.label)}</span>
                <span class="tr-style-preset-desc">${esc(preset.desc)}</span>
              </button>
            `).join('')}
          </div>
        </div>

        <div class="pop-section">
          <div class="pop-row" style="flex-wrap:wrap;">
            <span class="pop-label">本页翻译操作（第 ${currentPage + 1} / ${total || '?'} 页）</span>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary btn-sm tr-drawer-action-btn" id="tr-region-select-btn">
                ${iconHtml('crop', 'icon-sm')}<span>框选补译</span>
              </button>
              <button type="button" class="btn btn-primary btn-sm tr-drawer-action-btn" id="tr-force-retranslate">
                ${iconHtml('refresh', 'icon-sm')}<span>单页强制重译</span>
              </button>
            </div>
          </div>
          ${result ? `
            <div style="padding:10px 12px;border-radius:var(--r-md);background:var(--bg-secondary);font-size:12px;color:var(--ink-2);">
              <div>模型：<strong>${esc(result.model || '默认模型')}</strong> · 气泡：${result.bubbles?.length || 0} 处${keepOrigCount ? `（含 ${keepOrigCount} 处保留原图）` : ''} · ${result.from_cache ? '本地缓存秒开' : `耗时 ${result.latency_ms || 0}ms`}</div>
              ${result.page_summary ? `<div style="margin-top:4px;">剧情语境摘要：${esc(result.page_summary)}</div>` : ''}
            </div>
          ` : `
            <div style="font-size:12px;color:var(--ink-3);">当前页尚未加载译文，切换至「译文」或点击「单页强制重译」立即开始。</div>
          `}
          <div class="tr-batch-card" id="tr-batch-card">
            ${renderBatchSectionHtml()}
          </div>
        </div>

        ${suggested.length ? `
          <div class="pop-section">
            <div class="pop-label">AI 本页识别的新专有名词</div>
            <div class="chip-row">
              ${suggested.map((s) => `<span class="badge badge-neutral">${esc(s.source)} → ${esc(s.target)}</span>`).join('')}
            </div>
          </div>
        ` : ''}

        ${suggestedChars.length ? `
          <div class="pop-section">
            <div class="pop-label">AI 本页识别的新角色人设</div>
            <div class="chip-row">
              ${suggestedChars.map((c) => `<span class="badge badge-neutral">${esc(c.name)}${c.first_person ? `（自称：${esc(c.first_person)}）` : ''}</span>`).join('')}
            </div>
          </div>
        ` : ''}

        <div class="pop-section">
          <div class="pop-row" style="flex-wrap:wrap;">
            <div>
              <div class="pop-label">作品术语表与角色人设记忆</div>
              <div class="text-muted" style="font-size:12px;">维护专词译法、角色第一人称自称与口吻风格并锁定，确保跨话跨卷一致。</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary btn-sm" id="tr-open-glossary">
                ${iconHtml('glossary', 'icon-sm')}<span>术语表</span>
              </button>
              <button type="button" class="btn btn-secondary btn-sm" id="tr-open-characters">
                ${iconHtml('users', 'icon-sm')}<span>角色人设</span>
              </button>
              <button type="button" class="btn btn-ghost btn-sm" id="tr-goto-settings">
                ${iconHtml('settings', 'icon-sm')}<span>模型设置</span>
              </button>
            </div>
          </div>
        </div>
      `,
      onMount: (panel, close) => {
        const bindBatchEvents = () => {
          const card = panel.querySelector('#tr-batch-card');
          if (!card) return;
          card.querySelector('#tr-prefetch-chapter')?.addEventListener('click', () => {
            bridge.haptic('light');
            state.batchConfirmOpen = true;
            refreshBatchCard();
          });
          card.querySelector('#tr-confirm-next10')?.addEventListener('click', () => {
            bridge.haptic('light');
            state.batchConfirmOpen = false;
            startChapterPrefetch(currentPage, { maxCount: 10 });
          });
          card.querySelector('#tr-confirm-all')?.addEventListener('click', () => {
            bridge.haptic('light');
            state.batchConfirmOpen = false;
            startChapterPrefetch(currentPage);
          });
          card.querySelector('#tr-confirm-cancel')?.addEventListener('click', () => {
            state.batchConfirmOpen = false;
            refreshBatchCard();
          });
          card.querySelector('#tr-batch-pause')?.addEventListener('click', () => {
            bridge.haptic('light');
            pauseChapterPrefetch();
          });
          card.querySelector('#tr-batch-resume')?.addEventListener('click', () => {
            bridge.haptic('light');
            resumeChapterPrefetch();
          });
          card.querySelector('#tr-batch-cancel')?.addEventListener('click', () => {
            bridge.haptic('light');
            state.batchConfirmOpen = false;
            cancelChapterPrefetch();
            showToast('已取消整章后台预译', 'info', 1600);
          });
        };

        panel.querySelectorAll('#tr-sfx-mode-seg [data-sfx-mode]').forEach((btn) => {
          btn.addEventListener('click', () => {
            bridge.haptic('light');
            setSfxMode(btn.dataset.sfxMode);
            panel.querySelectorAll('#tr-sfx-mode-seg [data-sfx-mode]').forEach((b) => {
              b.classList.toggle('active', b.dataset.sfxMode === state.sfxMode);
            });
          });
        });
        const syncFontScaleLabel = () => {
          const resetBtn = panel.querySelector('#tr-font-reset');
          if (resetBtn) resetBtn.textContent = `${Math.round(state.fontScale * 100)}%`;
        };
        panel.querySelector('#tr-font-dec')?.addEventListener('click', () => {
          bridge.haptic('light');
          setFontScale(state.fontScale - 0.1);
          syncFontScaleLabel();
        });
        panel.querySelector('#tr-font-reset')?.addEventListener('click', () => {
          bridge.haptic('light');
          setFontScale(1.0);
          syncFontScaleLabel();
        });
        panel.querySelector('#tr-font-inc')?.addEventListener('click', () => {
          bridge.haptic('light');
          setFontScale(state.fontScale + 0.1);
          syncFontScaleLabel();
        });

        const refreshBatchCard = () => {
          if (!panel.isConnected) {
            state.drawerUpdater = null;
            return;
          }
          const card = panel.querySelector('#tr-batch-card');
          if (!card) return;
          card.innerHTML = renderBatchSectionHtml();
          bindBatchEvents();
        };

        state.drawerUpdater = refreshBatchCard;
        bindBatchEvents();

        panel.querySelectorAll('#tr-drawer-mode [data-mode]').forEach((btn) => {
          btn.addEventListener('click', () => {
            setMode(btn.dataset.mode);
            close();
          });
        });

        const updateDrawerStylePresetUi = (presetId) => {
          const normalized = normalizeStylePreset(presetId);
          panel.querySelectorAll('#tr-drawer-style-preset [data-style-preset]').forEach((b) => {
            const active = b.dataset.stylePreset === normalized;
            b.classList.toggle('active', active);
            b.setAttribute('aria-checked', String(active));
          });
        };

        if (!store.translateConfig) {
          api.getTranslateConfig().then((cfg) => {
            if (!panel.isConnected || !cfg || typeof cfg !== 'object') return;
            store.translateConfig = cfg;
            updateDrawerStylePresetUi(cfg.style_preset);
          }).catch(() => {});
        }

        panel.querySelectorAll('#tr-drawer-style-preset [data-style-preset]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const nextPreset = normalizeStylePreset(btn.dataset.stylePreset);
            const presetMeta = STYLE_PRESETS.find((p) => p.id === nextPreset);
            updateDrawerStylePresetUi(nextPreset);
            bridge.haptic('light');
            try {
              let baseCfg = store.translateConfig;
              if (!baseCfg || typeof baseCfg !== 'object') {
                baseCfg = await api.getTranslateConfig().catch(() => ({}));
              }
              const payload = { ...(baseCfg || {}), style_preset: nextPreset };
              delete payload.api_key_masked;
              delete payload.has_api_key;
              const saved = await api.putTranslateConfig(payload);
              if (saved && typeof saved === 'object') {
                store.translateConfig = saved;
              } else {
                store.translateConfig = { ...(baseCfg || {}), style_preset: nextPreset };
              }
              showToast(`已切换文风为「${presetMeta?.label || nextPreset}」，重译后生效`, 'success', 1800);
            } catch {
              updateDrawerStylePresetUi(store.translateConfig?.style_preset || 'natural');
            }
          });
        });
        panel.querySelector('#tr-region-select-btn')?.addEventListener('click', () => {
          close();
          enterRegionSelectMode();
        });
        panel.querySelector('#tr-force-retranslate')?.addEventListener('click', () => {
          if (state.mode === 'original') state.mode = 'translated';
          close();
          ensurePagesTranslated(visible, { force: true });
        });
        panel.querySelector('#tr-open-glossary')?.addEventListener('click', () => {
          close();
          openGlossaryDrawer(ctx.getWorkId?.(), ctx.getTitle?.(), {
            suggestedEntries: suggested,
          });
        });
        panel.querySelector('#tr-open-characters')?.addEventListener('click', () => {
          close();
          openCharactersDrawer(ctx.getWorkId?.(), ctx.getTitle?.(), {
            suggestedCharacters: suggestedChars,
          });
        });
        panel.querySelector('#tr-goto-settings')?.addEventListener('click', () => {
          close();
          ctx.onRequestCloseReader?.();
          navigate('settings');
        });
      },
    });
  }

  function destroy() {
    state.destroyed = true;
    state.drawerUpdater = null;
    state.regionSelect.active = false;
    state.regionSelect.submitting = false;
    state.regionSelect.targetPage = -1;
    if (boundRoot && rootClickHandler) {
      boundRoot.removeEventListener('click', rootClickHandler, true);
    }
    boundRoot = null;
    rootClickHandler = null;
    if (windowKeydownHandler && typeof window !== 'undefined') {
      window.removeEventListener('keydown', windowKeydownHandler);
    }
    windowKeydownHandler = null;
    if (xraySpaceKeyDown && typeof window !== 'undefined') {
      window.removeEventListener('keydown', xraySpaceKeyDown);
      window.removeEventListener('keyup', xraySpaceKeyUp);
      window.removeEventListener('blur', xrayBlurHandler);
    }
    xraySpaceKeyDown = null;
    xraySpaceKeyUp = null;
    xrayBlurHandler = null;
    setXrayPeeking(false);
    state.batchPrefetch.runId += 1;
    state.batchPrefetch.status = 'cancelled';
    state.batchPrefetch.queue = [];
    clearBilingualCard();
    for (const timer of state.compactTimers.values()) {
      clearTimeout(timer);
    }
    state.compactTimers.clear();
    for (const ro of state.resizeObservers.values()) {
      try { ro.disconnect(); } catch { /* ignore */ }
    }
    state.resizeObservers.clear();
    syncTranslatingLiveClass();
  }

  return {
    getMode,
    setMode,
    cycleMode,
    ensurePagesTranslated,
    renderOverlayInto,
    renderModePillHtml,
    renderStatusPillHtml,
    renderBilingualCard,
    openTranslateDrawer,
    enterRegionSelectMode,
    exitRegionSelectMode,
    handleSseDone,
    handleSseFailed,
    destroy,
  };
}
