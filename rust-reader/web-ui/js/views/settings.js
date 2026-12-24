/* ==========================================================================
   页间 v6 · 设置中心
   - 4 套精调护眼主题即时预览 + 独立临时夜读开关（绝不覆盖日间主题，根治 E22）
   - 多模态大模型漫画翻译设置（Gemini 原生 / OpenAI 兼容、快捷模板、实测连接、Token 统计与清缓存）
   - 实时下载队列管理（SSE 实时进度条、暂停/继续/插队/重试/取消）
   - 存储空间 5 段分离柱状条（原文件/下载/封面/缓存/翻译库，根治 E14）+ 一键安全清缓存
   - 备份导出 / 恢复预览与确认恢复 / AniList & Kitsu 追踪 / 系统健康与局域网信息
   ========================================================================== */

import { api } from '../api.js';
import { openMigrationImport } from './migration.js';
import { bindIconSettings, iconSettingsRow } from '../app-icons.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import { crossfadeTheme, haptic, burstParticles, prefersReducedMotion } from '../motion.js';
import { frogInteractiveArt, bindFrogInteractions, milkFrogMark, currentCoverTitle } from '../mugi.js';
import {
  store,
  updateAppSettings,
  setGlobalIncognito,
  isMilkFrogSkin,
  setMilkFrogSkin,
  openModal,
  showToast,
  esc,
  formatBytes,
} from '../state.js';
import {
  DOWNLOAD_FILTERS,
  normalizeDownloadFilter,
  summarizeDownloadQueue,
  filterDownloadTasks,
  fetchFreshDownloadTasks,
  batchRetryFailedDownloads,
  batchClearCompletedDownloads,
} from './detail-batch.js';

const THEME_ITEMS = [
  { id: 'pure_white', name: '纯净白', sample: '日间清爽通透', cls: 'theme-swatch-pure', bg: '#FFFFFF', card: '#F5F5F7', ink: '#1C1C1E', sub: '#525258', accent: '#146F5D', accentInk: '#FFFFFF' },
  { id: 'warm_paper', name: '暖纸白', sample: '纸质柔和护眼', cls: 'theme-swatch-warm', bg: '#F8F3E8', card: '#FDFBF6', ink: '#231E1A', sub: '#544B41', accent: '#AE402B', accentInk: '#FFFFFF' },
  { id: 'soft_gray', name: '柔灰', sample: '低反差静谧阅读', cls: 'theme-swatch-gray', bg: '#F2F2F5', card: '#F8F8FA', ink: '#1F1F24', sub: '#4E4E56', accent: '#146F5D', accentInk: '#FFFFFF' },
  { id: 'oled_black', name: 'OLED 纯黑', sample: '深邃暗夜零炫光', cls: 'theme-swatch-oled', bg: '#000000', card: '#131316', ink: '#F2F2F7', sub: '#B8B8C0', accent: '#51BB9D', accentInk: '#091C17' },
];

const AI_TEMPLATES = [
  {
    id: 'gemini_flash',
    label: 'Gemini 2.5 Flash',
    provider: 'gemini_native',
    base_url: 'https://generativelanguage.googleapis.com',
    model: 'gemini-2.5-flash',
  },
  {
    id: 'openai_gpt4o',
    label: 'OpenAI GPT-4o',
    provider: 'open_ai_compatible',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o',
  },
  {
    id: 'custom_relay',
    label: '自定义中转',
    provider: 'open_ai_compatible',
    base_url: 'https://api.example.com/v1',
    model: 'gemini-2.5-flash',
  },
  {
    id: 'local_ollama',
    label: '本机 Ollama',
    provider: 'open_ai_compatible',
    base_url: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5vl:7b',
  },
];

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

let currentSettingsContainer = null;
let lastExportedBackupPath = '';
let activeDownloadFilter = 'all';

function normalizeProvider(p) {
  const s = String(p || '').toLowerCase();
  if (s.includes('gemini')) return 'gemini_native';
  return 'open_ai_compatible';
}

function formatNumber(n) {
  return (Number(n) || 0).toLocaleString('zh-CN');
}

function downloadStatusInfo(status) {
  switch (String(status || '').toLowerCase()) {
    case 'downloading':
    case 'running':
      return { label: '下载中', cls: 'badge-accent' };
    case 'paused':
      return { label: '已暂停', cls: 'badge-amber' };
    case 'completed':
    case 'done':
      return { label: '已完成', cls: 'badge-green' };
    case 'failed':
    case 'error':
      return { label: '失败', cls: 'badge-red' };
    case 'cancelled':
      return { label: '已取消', cls: 'badge-neutral' };
    default:
      return { label: '排队中', cls: 'badge-neutral' };
  }
}

function renderDownloadsProBarHtml(tasks, filter = activeDownloadFilter) {
  const currentFilter = normalizeDownloadFilter(filter);
  const { counts } = summarizeDownloadQueue(tasks);
  const hasFailed = counts.failed > 0;
  const hasCompleted = counts.completed > 0;

  return `
    <div class="dl-pro-bar">
      <div class="dl-filter-pills" role="tablist" aria-label="下载队列状态筛选">
        ${DOWNLOAD_FILTERS.map((item) => {
          const active = item.id === currentFilter;
          const count = counts[item.id] ?? 0;
          return `
            <button type="button"
                    class="dl-filter-pill ${active ? 'active' : ''}"
                    data-dl-filter="${esc(item.id)}"
                    role="tab"
                    aria-selected="${active ? 'true' : 'false'}">
              <span>${esc(item.label)}</span>
              <span class="dl-filter-count">${formatNumber(count)}</span>
            </button>
          `;
        }).join('')}
      </div>
      <div class="dl-batch-actions">
        <button type="button"
                class="btn btn-secondary btn-sm dl-batch-btn"
                id="dl-batch-retry-btn"
                ${hasFailed ? '' : 'disabled'}>
          ${iconHtml('refresh', 'icon-sm')}
          <span>全部重试失败项${hasFailed ? ` (${formatNumber(counts.failed)})` : ''}</span>
        </button>
        <button type="button"
                class="btn btn-ghost btn-sm dl-batch-btn"
                id="dl-batch-clear-btn"
                ${hasCompleted ? '' : 'disabled'}>
          ${iconHtml('trash', 'icon-sm')}
          <span>清理已完成${hasCompleted ? ` (${formatNumber(counts.completed)})` : ''}</span>
        </button>
      </div>
    </div>
  `;
}

// v7.5 U13d · 下载进度环：记录各任务上一次状态，识别「正在本页注视下完成」的任务
const dlPrevStatus = new Map();
const dlJustCompleted = new Map(); // taskId -> 完成时刻时间戳（ms）

function markDownloadStatusTransitions(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const now = Date.now();
  const isDoneStatus = (s) => ['completed', 'done'].includes(String(s || '').toLowerCase());
  list.forEach((t) => {
    const id = String(t.id);
    const prev = dlPrevStatus.get(id);
    const curr = String(t.status || '').toLowerCase();
    if (prev && !isDoneStatus(prev) && isDoneStatus(curr)) {
      dlJustCompleted.set(id, now);
      haptic('success'); // 下载完成触觉（reduced-motion 不抑制触觉）
    }
    dlPrevStatus.set(id, curr);
  });
  // 清理：动画窗口结束后遗忘，避免今后渲染误判
  dlJustCompleted.forEach((ts, id) => {
    if (now - ts > 4200) dlJustCompleted.delete(id);
  });
  // 任务消失时清除记忆
  const alive = new Set(list.map((t) => String(t.id)));
  dlPrevStatus.forEach((_, id) => { if (!alive.has(id)) dlPrevStatus.delete(id); });
}

/** SVG 圆环进度（stroke-dashoffset 描边填充）；justCompleted 时环满 → ✓ 描边绘入 → 轻弹消失 */
function renderDownloadRingHtml({ pct, justCompleted }) {
  const r = 8;
  const c = (2 * Math.PI * r).toFixed(2);
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  if (justCompleted) {
    return `
      <span class="dl-ring is-celebrating" aria-hidden="true">
        <svg class="dl-ring-svg" viewBox="0 0 24 24">
          <circle class="dl-ring-track" cx="12" cy="12" r="${r}"></circle>
          <circle class="dl-ring-fill" cx="12" cy="12" r="${r}"
                  stroke-dasharray="${c}" stroke-dashoffset="0"></circle>
          <path class="dl-ring-check" d="M8.2 12.4l2.5 2.5 5.1-5.4" pathLength="1"
                stroke-dasharray="1" stroke-dashoffset="1"></path>
        </svg>
      </span>
    `;
  }
  const offset = (c * (1 - clamped / 100)).toFixed(2);
  return `
    <span class="dl-ring" role="progressbar" aria-valuenow="${clamped}" aria-valuemin="0" aria-valuemax="100" aria-label="下载进度">
      <svg class="dl-ring-svg" viewBox="0 0 24 24">
        <circle class="dl-ring-track" cx="12" cy="12" r="${r}"></circle>
        <circle class="dl-ring-fill" cx="12" cy="12" r="${r}"
                stroke-dasharray="${c}" stroke-dashoffset="${offset}"></circle>
      </svg>
    </span>
  `;
}

function renderDownloadsListHtml(tasks, filter = activeDownloadFilter) {
  const allTasks = Array.isArray(tasks) ? tasks : [];
  if (allTasks.length === 0) {
    return `<p class="text-muted settings-empty-note">下载队列空闲。在「探索」中点开任意在线漫画章节即可加入离线下载。</p>`;
  }
  const currentFilter = normalizeDownloadFilter(filter);
  const visibleTasks = filterDownloadTasks(allTasks, currentFilter);
  if (visibleTasks.length === 0) {
    const label = DOWNLOAD_FILTERS.find((item) => item.id === currentFilter)?.label || '当前筛选';
    return `<p class="text-muted settings-empty-note">「${esc(label)}」分类下暂无下载任务。</p>`;
  }
  return visibleTasks.map((t) => {
    const st = downloadStatusInfo(t.status);
    const total = Number(t.total_pages) || 0;
    const done = Number(t.completed_pages ?? t.downloaded_pages) || 0;
    // v8.0 U13d 冷启动首帧防 0% 闪烁：
    // 进度在渲染首帧就按「当时真实值」同步写入 stroke-dashoffset/aria-valuenow——
    // total_pages 尚未就位时退化使用后端直给的 progress 比例/百分比字段，
    // 绝不出现「先渲染 0% 再在下一帧跳到真实进度」的冷启动闪烁。
    let pct;
    if (total > 0) {
      pct = Math.min(100, Math.round((done / total) * 100));
    } else if (t.status === 'completed' || t.status === 'done') {
      pct = 100;
    } else {
      const rawProgress = Number(t.progress ?? t.percent ?? t.pct);
      if (Number.isFinite(rawProgress) && rawProgress > 0) {
        // 兼容 0–1 比例与 0–100 百分比两种后端表达
        pct = rawProgress <= 1 ? Math.round(rawProgress * 100) : Math.min(100, Math.round(rawProgress));
      } else {
        pct = 0;
      }
    }
    const isPaused = t.status === 'paused';
    const isFailed = t.status === 'failed' || t.status === 'error';
    const isDone = t.status === 'completed' || t.status === 'done' || t.status === 'cancelled';
    const isActive = !isDone && !isFailed;
    const justCompleted = dlJustCompleted.has(String(t.id));
    const title = [t.manga_title, t.chapter_title].filter(Boolean).join(' · ') || t.id;

    return `
      <div class="download-task-row" data-dl-id="${esc(t.id)}">
        <div class="download-task-top">
          <div class="download-task-title" title="${esc(title)}">${esc(title)}</div>
          <span class="badge ${st.cls}">${st.label}${total ? ` · ${done}/${total}` : ''}</span>
          ${(isActive || justCompleted) ? renderDownloadRingHtml({ pct, justCompleted }) : ''}
          <div class="download-task-actions">
            ${!isDone && !isFailed ? (
              isPaused
                ? `<button type="button" class="btn btn-secondary btn-sm" data-dl-act="resume" data-dl-id="${esc(t.id)}">${iconHtml('play', 'icon-sm')}<span>继续</span></button>`
                : `<button type="button" class="btn btn-secondary btn-sm" data-dl-act="pause" data-dl-id="${esc(t.id)}">${iconHtml('pause', 'icon-sm')}<span>暂停</span></button>`
            ) : ''}
            ${!isDone && !isFailed ? `<button type="button" class="btn btn-ghost btn-sm" data-dl-act="prioritize" data-dl-id="${esc(t.id)}">插队</button>` : ''}
            ${isFailed ? `<button type="button" class="btn btn-primary btn-sm" data-dl-act="retry" data-dl-id="${esc(t.id)}">${iconHtml('refresh', 'icon-sm')}<span>重试</span></button>` : ''}
            ${!isDone ? `<button type="button" class="icon-btn settings-danger-icon" data-dl-act="cancel" data-dl-id="${esc(t.id)}" aria-label="取消任务">${iconHtml('close', 'icon-sm')}</button>` : ''}
          </div>
        </div>
        ${!isActive && !justCompleted ? `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>` : ''}
        ${t.error ? `<div class="download-task-error">${esc(t.error)}</div>` : ''}
      </div>
    `;
  }).join('');
}

/**
 * 供 app.js 在收到 SSE download_updated 事件时局部热更新下载队列
 */
export function updateDownloadsInSettings(tasks) {
  markDownloadStatusTransitions(Array.isArray(tasks) ? tasks : store.downloads);
  store.downloads = Array.isArray(tasks) ? tasks : store.downloads;
  if (!currentSettingsContainer || !document.body.contains(currentSettingsContainer)) return;
  const barHost = currentSettingsContainer.querySelector('#settings-downloads-bar');
  if (barHost) {
    barHost.innerHTML = renderDownloadsProBarHtml(store.downloads, activeDownloadFilter);
    bindDownloadProBar(barHost);
  }
  const host = currentSettingsContainer.querySelector('#settings-downloads-host');
  if (!host) return;
  host.innerHTML = renderDownloadsListHtml(store.downloads, activeDownloadFilter);
  bindDownloadButtons(host);
  bindDownloadRingAnimations(host);
}

/** U13d 完成庆祝收尾：✓ 绘入后整环轻弹消失（动画结束即清理，绝不残留隐藏 DOM 干扰布局） */
function bindDownloadRingAnimations(host) {
  host.querySelectorAll('.dl-ring.is-celebrating').forEach((ring) => {
    ring.addEventListener('animationend', (e) => {
      if (e.animationName === 'dl-ring-pop-out') {
        ring.style.display = 'none';
      }
    });
  });
}

function bindDownloadProBar(barHost) {
  barHost.querySelectorAll('[data-dl-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = normalizeDownloadFilter(btn.dataset.dlFilter);
      if (next === activeDownloadFilter) return;
      activeDownloadFilter = next;
      haptic('light');
      updateDownloadsInSettings(store.downloads);
    });
  });

  barHost.querySelector('#dl-batch-retry-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const result = await batchRetryFailedDownloads(store.downloads, api);
      const fresh = await fetchFreshDownloadTasks(api);
      updateDownloadsInSettings(fresh);
      if (result.total === 0) {
        showToast('当前没有失败的下载任务', 'info', 1600);
      } else if (result.failed === 0) {
        haptic('success');
        showToast(`已重新排队 ${result.succeeded} 项失败任务`, 'success', 1800);
      } else {
        showToast(`已重试 ${result.succeeded}/${result.total} 项失败任务`, 'info', 2000);
      }
    } catch {
      showToast('批量重试失败任务时出错', 'error', 2000);
    } finally {
      if (document.body.contains(btn)) btn.disabled = false;
    }
  });

  barHost.querySelector('#dl-batch-clear-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const result = await batchClearCompletedDownloads(store.downloads, api);
      const fresh = await fetchFreshDownloadTasks(api);
      updateDownloadsInSettings(fresh);
      if (result.total === 0) {
        showToast('当前没有可清理的已完成记录', 'info', 1600);
      } else if (result.failed === 0) {
        haptic('success');
        showToast(`已清理 ${result.succeeded} 条已完成记录`, 'success', 1800);
      } else {
        showToast(`已清理 ${result.succeeded}/${result.total} 条已完成记录`, 'info', 2000);
      }
    } catch {
      showToast('清理已完成记录时出错', 'error', 2000);
    } finally {
      if (document.body.contains(btn)) btn.disabled = false;
    }
  });
}

function bindDownloadButtons(host) {
  host.querySelectorAll('[data-dl-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.dlId;
      const action = btn.dataset.dlAct;
      btn.disabled = true;
      try {
        await api.downloadAction(id, action);
        const fresh = await fetchFreshDownloadTasks(api);
        updateDownloadsInSettings(fresh);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function renderStorageHtml(storage, health) {
  const s = storage || {};
  const archives = Number(s.archives_bytes) || 0;
  const downloads = Number(s.downloads_bytes) || 0;
  const covers = Number(s.covers_bytes) || 0;
  const cache = Number(s.cache_bytes) || 0;
  const trDb = Number(s.translation_db_bytes) || 0;
  const total = Number(s.total_bytes) || (archives + downloads + covers + cache + trDb);
  const denom = Math.max(1, total);

  const segs = [
    { label: '本地原文件', bytes: archives, cls: 'seg-archives' },
    { label: '离线下载', bytes: downloads, cls: 'seg-downloads' },
    { label: '封面缩略图', bytes: covers, cls: 'seg-covers' },
    { label: '可清缓存', bytes: cache, cls: 'seg-cache' },
    { label: '翻译缓存库', bytes: trDb, cls: 'seg-translate' },
  ];

  return `
    <div class="storage-summary-head">
      <div class="storage-summary-total">Sumi 占用总计：${esc(formatBytes(total))}</div>
      ${health?.disk_free_bytes ? `<div class="storage-summary-free">所在磁盘可用：${esc(formatBytes(health.disk_free_bytes))}</div>` : ''}
    </div>
    <div class="storage-bar" role="img" aria-label="存储空间分类占用">
      ${segs.map((seg) => {
        const pct = total > 0 ? Math.max(seg.bytes > 0 ? 1.5 : 0, (seg.bytes / denom) * 100) : 0;
        return `<div class="storage-seg ${seg.cls}" style="width:${pct.toFixed(2)}%;" title="${esc(seg.label)}：${esc(formatBytes(seg.bytes))}"></div>`;
      }).join('')}
    </div>
    <div class="storage-legend">
      ${segs.map((seg) => `
        <div class="storage-legend-item">
          <span class="legend-dot ${seg.cls}"></span>
          <span class="storage-legend-label">${esc(seg.label)}</span>
          <strong class="storage-legend-val">${esc(formatBytes(seg.bytes))}</strong>
        </div>
      `).join('')}
    </div>
  `;
}

export async function renderSettingsView(container, actions) {
  currentSettingsContainer = container;
  container.innerHTML = `
    <div class="empty-state">
      <div class="spinner"></div>
      <p class="empty-desc" style="margin-top:12px;">正在加载设置与系统状态…</p>
    </div>
  `;

  const [trCfgRes, trStatsRes, dlRes, storageRes, trackersRes, healthRes] = await Promise.all([
    api.getTranslateConfig().catch(() => null),
    api.getTranslateStats().catch(() => null),
    api.getDownloads().catch(() => null),
    api.getStorageBreakdown({ silent: true }).catch(() => null),
    api.getTrackers().catch(() => null),
    api.getHealth().catch(() => null),
  ]);

  if (healthRes) store.health = healthRes;
  const tasks = Array.isArray(dlRes?.tasks) ? dlRes.tasks : (Array.isArray(dlRes) ? dlRes : []);
  markDownloadStatusTransitions(tasks);
  store.downloads = tasks;

  const trCfg = {
    enabled: Boolean(trCfgRes?.enabled),
    provider: normalizeProvider(trCfgRes?.provider || 'gemini_native'),
    base_url: trCfgRes?.base_url || 'https://generativelanguage.googleapis.com',
    api_key_masked: trCfgRes?.api_key_masked || '',
    has_api_key: Boolean(trCfgRes?.has_api_key),
    model: trCfgRes?.model || 'gemini-2.5-flash',
    target_lang: trCfgRes?.target_lang || 'zh-CN',
    source_lang: trCfgRes?.source_lang || 'auto',
    style_preset: normalizeStylePreset(trCfgRes?.style_preset),
    style_prompt: trCfgRes?.style_prompt || '自然口语化的漫画中文翻译，忠实原意并保留角色语气张力。',
    prefetch_ahead: Number(trCfgRes?.prefetch_ahead ?? 2),
    max_image_edge: Number(trCfgRes?.max_image_edge ?? 1600),
    timeout_secs: Number(trCfgRes?.timeout_secs ?? 45),
    auto_compact_overflow: trCfgRes?.auto_compact_overflow !== false,
    skip_readable_hanzi: trCfgRes?.skip_readable_hanzi !== false,
    smart_sfx_style: trCfgRes?.smart_sfx_style !== false,
  };
  store.translateConfig = trCfg;

  const trStats = trStatsRes || {
    cached_pages: 0,
    total_prompt_tokens: 0,
    total_completion_tokens: 0,
    edited_bubbles: 0,
  };

  const trackers = trackersRes || {};
  const anilist = trackers.anilist || {};
  const kitsu = trackers.kitsu || {};
  const health = store.health || {};
  const appCfg = store.appSettings;
  const currentThemeName = THEME_ITEMS.find((t) => t.id === appCfg.theme)?.name || '暖纸白';
  const appearanceSummary = () => `${isMilkFrogSkin() ? '奶蛙皮肤' : (THEME_ITEMS.find((t) => t.id === store.appSettings.theme)?.name || '暖纸白')} · ${currentCoverTitle()}`;
  const translateSummary = () => (store.translateConfig?.enabled ? (store.health?.translator_ready ? '已就绪' : '待填 Key') : '已关闭');
  const storageSummary = () => {
    const s = storageRes || {};
    const total = Number(s.total_bytes)
      || ((Number(s.archives_bytes) || 0) + (Number(s.downloads_bytes) || 0) + (Number(s.covers_bytes) || 0) + (Number(s.cache_bytes) || 0) + (Number(s.translation_db_bytes) || 0));
    return total > 0 ? formatBytes(total) : '已整理';
  };

  container.innerHTML = `
    <section class="settings-view is-settings-index" id="settings-view-root">
      <!-- 一级首页顶栏 -->
      <header class="page-header sumi-heading-row settings-index-head">
        <div class="page-title-group">
          <h1 class="page-title">设置</h1>
        </div>
      </header>

      <!-- 二级子页固定返回栏（仅进入子页时显示） -->
      <header class="settings-subbar" id="settings-subbar" hidden>
        <button type="button" class="settings-sub-back" id="settings-sub-back" aria-label="返回设置首页">
          ${iconHtml('chevron-left', 'icon-sm')}<span>设置</span>
        </button>
        <h1 class="settings-sub-title" id="settings-sub-title">外观与图标</h1>
        <span class="settings-sub-spacer" aria-hidden="true"></span>
      </header>

      <div class="settings-search-wrap" id="settings-search-wrap">
        <label class="search-field" aria-label="即时搜索设置项">
          ${iconHtml('search', 'icon-sm')}
          <input id="settings-search-input" type="search" placeholder="搜索设置" autocomplete="off" />
          <button type="button" class="search-clear" id="settings-search-clear" aria-label="清空搜索" hidden>${iconHtml('close', 'icon-sm')}</button>
        </label>
        <div id="settings-search-empty" class="text-muted" style="font-size:12px;margin-top:6px;" hidden>未找到匹配的设置项，换个关键词试试。</div>
      </div>

      <!-- 一屏清爽首页：3 个高频一键开关 + 5 个分组二级入口 -->
      <div class="settings-index" id="settings-index">
        <div class="settings-nav-card">
          <div class="settings-nav-row is-toggle-row">
            <span class="settings-nav-icon is-frog" id="quick-frog-icon" aria-hidden="true">${milkFrogMark('reading')}</span>
            <span class="settings-nav-label">
              <span class="settings-nav-title">奶蛙主题皮肤</span>
              <span class="settings-nav-hint">奶油柔黄 × 豆绿 · 含全套奶蛙彩蛋</span>
            </span>
            <label class="switch" aria-label="开启奶蛙主题皮肤">
              <input type="checkbox" id="set-quick-frog" ${isMilkFrogSkin() ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="settings-nav-row is-toggle-row">
            <span class="settings-nav-icon is-indigo" aria-hidden="true">${iconHtml('moon', 'icon-sm')}</span>
            <span class="settings-nav-label">
              <span class="settings-nav-title">临时夜读</span>
              <span class="settings-nav-hint">不覆盖日间主题，随时切回</span>
            </span>
            <label class="switch" aria-label="临时夜读">
              <input type="checkbox" id="set-quick-night" ${appCfg.night_override ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="settings-nav-row is-toggle-row">
            <span class="settings-nav-icon is-slate" aria-hidden="true">${iconHtml('eye-off', 'icon-sm')}</span>
            <span class="settings-nav-label">
              <span class="settings-nav-title">无痕阅读</span>
              <span class="settings-nav-hint">不记录翻页进度与阅读历史</span>
            </span>
            <label class="switch" aria-label="无痕阅读">
              <input type="checkbox" id="set-quick-incognito" ${store.incognito ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
        </div>

        <div class="settings-nav-card">
          <button type="button" class="settings-nav-row" data-open-pane="appearance" data-pane-title="外观与图标">
            <span class="settings-nav-icon is-amber" aria-hidden="true">${iconHtml('sun', 'icon-sm')}</span>
            <span class="settings-nav-label"><span class="settings-nav-title">外观与图标</span></span>
            <span class="settings-nav-val" id="nav-val-appearance">${esc(appearanceSummary())}</span>
            <span class="settings-nav-chev" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
          </button>
          <button type="button" class="settings-nav-row" data-open-pane="translate" data-pane-title="AI 漫画翻译">
            <span class="settings-nav-icon is-violet" aria-hidden="true">${iconHtml('sparkles', 'icon-sm')}</span>
            <span class="settings-nav-label"><span class="settings-nav-title">AI 漫画翻译</span></span>
            <span class="settings-nav-val" id="nav-val-translate">${esc(translateSummary())}</span>
            <span class="settings-nav-chev" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
          </button>
        </div>

        <div class="settings-nav-card">
          <button type="button" class="settings-nav-row" data-open-pane="data" data-pane-title="迁入与备份">
            <span class="settings-nav-icon is-teal" aria-hidden="true">${iconHtml('upload', 'icon-sm')}</span>
            <span class="settings-nav-label"><span class="settings-nav-title">迁入与备份</span></span>
            <span class="settings-nav-val">备份 · 追踪</span>
            <span class="settings-nav-chev" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
          </button>
          <button type="button" class="settings-nav-row" data-open-pane="storage" data-pane-title="下载与存储">
            <span class="settings-nav-icon is-rose" aria-hidden="true">${iconHtml('download', 'icon-sm')}</span>
            <span class="settings-nav-label"><span class="settings-nav-title">下载与存储</span></span>
            <span class="settings-nav-val" id="nav-val-storage">${esc(storageSummary())}</span>
            <span class="settings-nav-chev" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
          </button>
        </div>

        <div class="settings-nav-card">
          <button type="button" class="settings-nav-row" data-open-pane="system" data-pane-title="局域网与系统">
            <span class="settings-nav-icon is-sage" aria-hidden="true">${iconHtml('globe', 'icon-sm')}</span>
            <span class="settings-nav-label"><span class="settings-nav-title">局域网与系统</span></span>
            <span class="settings-nav-val">${health.lan_mode ? '局域网' : '仅本机'}</span>
            <span class="settings-nav-chev" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
          </button>
        </div>
      </div>

      <div class="settings-stack" id="settings-stack">
        <!-- 1. 外观与护眼主题 -->
        <section class="settings-group" data-pane="appearance" data-search-keywords="外观 主题 护眼 暖纸 纯净 柔灰 OLED 夜读 奶蛙 皮肤 图标 桌面 封面 无痕">
          <div class="settings-group-head">
            <div>
              <h2 class="settings-group-title">护眼主题与皮肤</h2>
              <p class="settings-group-desc">四套低视觉杂讯护眼纸面，外加可选奶蛙主题皮肤。</p>
            </div>
          </div>
          <div class="theme-grid" role="radiogroup" aria-label="主主题选择">
            ${THEME_ITEMS.map((th) => `
              <button type="button" class="theme-swatch ${th.cls} ${appCfg.theme === th.id ? 'active' : ''}"
                      data-set-theme="${th.id}" role="radio" aria-checked="${appCfg.theme === th.id}"
                      style="--ts-bg:${th.bg};--ts-card:${th.card};--ts-ink:${th.ink};--ts-sub:${th.sub};--ts-accent:${th.accent};--ts-accent-ink:${th.accentInk};">
                <span class="theme-swatch-preview" aria-hidden="true">
                  <span class="ts-topbar">
                    <span class="ts-title-line"></span>
                    <span class="ts-dot"></span>
                  </span>
                  <span class="ts-canvas">
                    <span class="ts-cover"></span>
                    <span class="ts-lines">
                      <span class="ts-bar is-head"></span>
                      <span class="ts-bar is-short"></span>
                      <span class="ts-progress"><span class="ts-progress-fill"></span></span>
                    </span>
                  </span>
                </span>
                <span class="theme-swatch-meta">
                  <span class="theme-swatch-name">${th.name}</span>
                  <span class="theme-swatch-sample">${th.sample}</span>
                </span>
                <span class="theme-swatch-check" aria-hidden="true">${iconHtml('check', 'icon-sm')}</span>
              </button>
            `).join('')}
          </div>

          <div class="frog-skin-card ${isMilkFrogSkin() ? 'is-active' : ''}" id="frog-skin-card"
               data-search-keywords="奶蛙 皮肤 主题 奶油 豆绿 抽象 彩蛋 滑块 圆章">
            <div class="frog-skin-preview" id="frog-skin-preview" aria-hidden="true">
              ${milkFrogMark('reading')}
            </div>
            <div class="frog-skin-copy">
              <div class="frog-skin-title">
                <span>奶蛙主题皮肤</span>
                <span class="frog-skin-pill" id="frog-skin-pill">${isMilkFrogSkin() ? '已开启' : '专属皮肤'}</span>
              </div>
              <div class="frog-skin-sub">奶油柔黄 × 豆绿点缀（夜读自动切古典暗夜油画），解锁进度条奶蛙头、读完狂笑圆章与书架暗中观察。</div>
            </div>
            <label class="switch" title="开启或关闭奶蛙主题皮肤">
              <input type="checkbox" id="set-milkfrog-skin" ${isMilkFrogSkin() ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>

          <div class="settings-row">
            <div class="settings-row-copy">
              <div class="settings-row-title">临时夜读模式</div>
              <div class="settings-row-sub">临时切至夜间护眼，不覆盖当前选中的「${esc(currentThemeName)}」</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="set-night-override" ${appCfg.night_override ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>

          ${iconSettingsRow()}

          <div class="settings-row">
            <div class="settings-row-copy">
              <div class="settings-row-title">全局无痕阅读模式</div>
              <div class="settings-row-sub">暂停记录翻页进度、阅读历史与心流统计</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="set-incognito-toggle" ${store.incognito ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
        </section>

        <!-- 2. 多模态大模型漫画翻译设置 -->
        <section class="settings-group" data-pane="translate" data-search-keywords="翻译 气泡 坐标 直出 SQLite 缓存 术语 Gemini OpenAI API 协议 视觉模型 多模态 Token 原图 双语">
          <div class="settings-group-head">
            <div>
              <h2 class="settings-group-title">AI 漫画翻译</h2>
              <p class="settings-group-desc">翻译更自然，越看越顺眼。</p>
            </div>
            <label class="switch" title="启用 AI 翻译">
              <input type="checkbox" id="tr-enabled" ${trCfg.enabled ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>

          <div class="settings-row">
            <div class="settings-row-copy">
              <div class="settings-row-title">打开漫画时默认翻译显示</div>
              <div class="settings-row-sub">阅读器顶栏随时可切换</div>
            </div>
            <div class="segmented" id="set-def-tr-mode">
              <button type="button" class="segmented-item ${appCfg.default_translate_mode === 'original' ? 'active' : ''}" data-mode="original">原图</button>
              <button type="button" class="segmented-item ${appCfg.default_translate_mode === 'translated' ? 'active' : ''}" data-mode="translated">译文</button>
              <button type="button" class="segmented-item ${appCfg.default_translate_mode === 'bilingual' ? 'active' : ''}" data-mode="bilingual">双语</button>
            </div>
          </div>

          <details class="settings-tech-details">
            <summary class="settings-tech-summary">了解工作原理</summary>
            <p class="settings-tech-body">支持 Gemini 原生 API 与任意 OpenAI 兼容视觉接口；译文直接叠在原气泡位置，同一作品的术语跨页保持一致，翻译结果缓存在本机（SQLite）不重复消耗额度。</p>
          </details>

          <div class="field-group">
            <span class="field-label">快捷服务模板</span>
            <div class="template-chips">
              ${AI_TEMPLATES.map((tpl) => `
                <button type="button" class="chip" data-ai-tpl="${tpl.id}">${esc(tpl.label)}</button>
              `).join('')}
            </div>
          </div>

          <div class="field-group">
            <span class="field-label">接入方式</span>
            <div class="segmented" id="tr-provider-seg">
              <button type="button" class="segmented-item ${trCfg.provider === 'gemini_native' ? 'active' : ''}" data-provider="gemini_native">Gemini 原生 API</button>
              <button type="button" class="segmented-item ${trCfg.provider === 'open_ai_compatible' ? 'active' : ''}" data-provider="open_ai_compatible">OpenAI 兼容 API</button>
            </div>
          </div>

          <div class="form-grid-2">
            <div class="field-group">
              <label class="field-label" for="tr-base-url">Base URL</label>
              <input id="tr-base-url" class="input" type="url" value="${esc(trCfg.base_url)}" placeholder="https://generativelanguage.googleapis.com" />
            </div>
            <div class="field-group">
              <label class="field-label" for="tr-model">模型名称（Model）</label>
              <input id="tr-model" class="input" type="text" value="${esc(trCfg.model)}" placeholder="gemini-2.5-flash / gpt-4o" />
            </div>
          </div>

          <div class="field-group">
            <label class="field-label" for="tr-api-key">
              API Key
              ${trCfg.has_api_key ? `<span class="badge badge-green" style="margin-left:6px;">已配置 ${esc(trCfg.api_key_masked || '****')}</span>` : '<span class="badge badge-amber" style="margin-left:6px;">未配置</span>'}
            </label>
            <input id="tr-api-key" class="input" type="password" autocomplete="off"
                   placeholder="${trCfg.has_api_key ? '已加密保存，留空不覆盖原 Key；输入新值即可替换' : '粘贴你的 Gemini / OpenAI API Key（本机 Ollama 可留空）'}" />
          </div>

          <div class="form-grid-2">
            <div class="field-group">
              <label class="field-label" for="tr-target-lang">目标语言</label>
              <select id="tr-target-lang" class="select">
                <option value="zh-CN" ${trCfg.target_lang === 'zh-CN' ? 'selected' : ''}>简体中文 (zh-CN)</option>
                <option value="zh-TW" ${trCfg.target_lang === 'zh-TW' ? 'selected' : ''}>繁體中文 (zh-TW)</option>
                <option value="en" ${trCfg.target_lang === 'en' ? 'selected' : ''}>English (en)</option>
                <option value="ja" ${trCfg.target_lang === 'ja' ? 'selected' : ''}>日本語 (ja)</option>
              </select>
            </div>
            <div class="field-group">
              <label class="field-label" for="tr-source-lang">源漫画语言</label>
              <select id="tr-source-lang" class="select">
                <option value="auto" ${trCfg.source_lang === 'auto' ? 'selected' : ''}>自动识别 (auto)</option>
                <option value="ja" ${trCfg.source_lang === 'ja' ? 'selected' : ''}>日语漫画 (ja)</option>
                <option value="en" ${trCfg.source_lang === 'en' ? 'selected' : ''}>英语美漫 (en)</option>
                <option value="ko" ${trCfg.source_lang === 'ko' ? 'selected' : ''}>韩语条漫 (ko)</option>
              </select>
            </div>
          </div>

          <div class="form-grid-2">
            <div class="field-group">
              <label class="field-label" for="tr-prefetch">后台提前翻译页数（0–6）</label>
              <input id="tr-prefetch" class="input" type="number" min="0" max="6" value="${trCfg.prefetch_ahead}" />
            </div>
            <div class="field-group">
              <label class="field-label" for="tr-max-edge">送译图像长边上限（px）</label>
              <input id="tr-max-edge" class="input" type="number" min="800" max="3200" step="100" value="${trCfg.max_image_edge}" />
            </div>
          </div>

          <div class="field-group">
            <span class="field-label">翻译文风预设</span>
            <div class="tr-style-preset-grid" id="tr-style-preset-group" role="radiogroup" aria-label="翻译文风预设">
              ${STYLE_PRESETS.map((preset) => `
                <button type="button"
                        class="tr-style-preset-btn ${trCfg.style_preset === preset.id ? 'active' : ''}"
                        data-style-preset="${preset.id}"
                        role="radio"
                        aria-checked="${trCfg.style_preset === preset.id}">
                  <span class="tr-style-preset-name">${esc(preset.label)}</span>
                  <span class="tr-style-preset-desc">${esc(preset.desc)}</span>
                </button>
              `).join('')}
            </div>
          </div>

          <div class="field-group">
            <label class="field-label" for="tr-style-prompt">翻译风格与语气提示词</label>
            <textarea id="tr-style-prompt" class="textarea" style="min-height:74px;">${esc(trCfg.style_prompt)}</textarea>
          </div>

          <div class="settings-row">
            <div class="settings-row-copy">
              <div class="settings-row-title">溢出气泡自动精简重译</div>
              <div class="settings-row-sub">译文过长导致字号被迫过小时，自动发起纯文本精简重译（绝不重传图片、不覆盖人工编辑）</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="tr-auto-compact" ${trCfg.auto_compact_overflow ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>

          <div class="settings-row">
            <div class="settings-row-copy">
              <div class="settings-row-title">中文可读汉字/数字自动保留原图</div>
              <div class="settings-row-sub">如「第13話」等易读汉字/数字自动跳过遮盖以保留原画质感，并严格保护「大丈夫/手紙/勉強」等日中伪友词</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="tr-skip-hanzi" ${trCfg.skip_readable_hanzi ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>

          <div class="settings-row" style="margin-bottom:14px;">
            <div class="settings-row-copy">
              <div class="settings-row-title">拟声词与招牌智能无遮挡样式</div>
              <div class="settings-row-sub">复杂画面上的拟声词自动采用透明描边字，复杂招牌改用角落毛玻璃浮签，避免硬方块遮挡原画</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="tr-smart-sfx" ${trCfg.smart_sfx_style ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>

          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary" id="tr-save-btn">保存翻译配置</button>
            <button type="button" class="btn btn-secondary" id="tr-test-btn">
              ${iconHtml('sparkles', 'icon-sm')}<span>测试连接</span>
            </button>
            <button type="button" class="btn btn-ghost" id="tr-clear-cache-btn" style="margin-left:auto;color:var(--red);">
              ${iconHtml('trash', 'icon-sm')}<span>清空翻译缓存</span>
            </button>
          </div>
          <div id="tr-test-result" style="margin-top:12px;"></div>

          <div class="stats-strip" id="tr-stats-strip">
            <div class="stat-pill-card">
              <div class="stat-pill-val">${formatNumber(trStats.cached_pages)}</div>
              <div class="stat-pill-label">已缓存译页</div>
            </div>
            <div class="stat-pill-card">
              <div class="stat-pill-val">${formatNumber(trStats.edited_bubbles)}</div>
              <div class="stat-pill-label">人工微调气泡</div>
            </div>
            <div class="stat-pill-card">
              <div class="stat-pill-val">${formatNumber(trStats.total_prompt_tokens)}</div>
              <div class="stat-pill-label">累计 Prompt Tokens</div>
            </div>
            <div class="stat-pill-card">
              <div class="stat-pill-val">${formatNumber(trStats.total_completion_tokens)}</div>
              <div class="stat-pill-label">累计 Output Tokens</div>
            </div>
          </div>
        </section>

        <!-- 3. 离线下载队列管理 -->
        <section class="settings-group" data-pane="storage" data-search-keywords="下载 SSE 离线 插队 断点 重试 队列 进度">
          <div class="settings-group-head">
            <div>
              <h2 class="settings-group-title">离线下载队列</h2>
              <p class="settings-group-desc">章节下载进度实时同步，支持暂停、继续、优先下载与失败重试。</p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="dl-refresh-btn">
              ${iconHtml('refresh', 'icon-sm')}<span>刷新</span>
            </button>
          </div>
          <div id="settings-downloads-bar">${renderDownloadsProBarHtml(tasks, activeDownloadFilter)}</div>
          <div id="settings-downloads-host">${renderDownloadsListHtml(tasks, activeDownloadFilter)}</div>
        </section>

        <!-- 4. 存储空间明细（E14 透明分项） -->
        <section class="settings-group" data-pane="storage" data-search-keywords="存储 空间 缓存 清理 离线 漫画">
          <div class="settings-group-head">
            <div>
              <h2 class="settings-group-title">存储空间明细</h2>
              <p class="settings-group-desc">原漫画文件、离线下载与临时缓存严格分项统计；清缓存绝不删除你的藏书与翻译记录。</p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="storage-clean-btn">
              ${iconHtml('trash', 'icon-sm')}<span>安全清理缓存</span>
            </button>
          </div>
          <div id="settings-storage-host">${renderStorageHtml(storageRes, health)}</div>
        </section>

        <!-- 5. 备份、恢复与进度追踪 -->
        <section class="settings-group" data-pane="data" data-search-keywords="迁入 书架 备份 恢复 导出 导入 Komikku VeneraNext AniList Kitsu 追踪">
          <div class="settings-group-head">
            <div>
              <h2 class="settings-group-title">数据备份与外部追踪</h2>
              <p class="settings-group-desc">随时导出完整阅读进度、书签、分类与术语表；恢复前自动预览变更清单。</p>
            </div>
          </div>

          <div class="settings-row" style="flex-wrap:wrap;">
            <div class="settings-row-copy">
              <div class="settings-row-title">迁入书架</div>
              <div class="settings-row-sub">先预览收藏、分类与阅读记录，再合并到本机。</div>
            </div>
            <button type="button" class="btn btn-secondary migration-entry" id="migration-import">从 Komikku / VeneraNext 导入</button>
          </div>
          <div class="settings-row" style="flex-wrap:wrap;">
            <div class="settings-row-copy">
              <div class="settings-row-title">全量元数据备份与恢复</div>
              <div class="settings-row-sub">标准 ZIP 归档（亦兼容 Mangayomi JSON），换机或迁移 iPad 时先预览后一键无损还原</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary btn-sm" id="backup-export-btn">
                ${iconHtml('share', 'icon-sm')}<span>导出备份</span>
              </button>
              <button type="button" class="btn btn-secondary btn-sm" id="backup-restore-btn">
                ${iconHtml('restore', 'icon-sm')}<span>预览并恢复</span>
              </button>
            </div>
          </div>
          <div id="backup-export-result" style="margin-top:10px;"></div>

          <div class="form-grid-2" style="margin-top:14px;">
            <div class="field-group" style="margin-bottom:0;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
                <label class="field-label" for="trk-anilist-token" style="margin:0;">
                  AniList Access Token
                  ${anilist.has_token ? `<span class="badge badge-green" style="margin-left:6px;">已保存 ${esc(anilist.access_token_masked || '')}</span>` : ''}
                </label>
                <label class="switch" title="启用 AniList 同步">
                  <input type="checkbox" id="trk-anilist-enabled" ${anilist.enabled ? 'checked' : ''} />
                  <span class="switch-track"></span>
                </label>
              </div>
              <input id="trk-anilist-token" class="input" type="password" value=""
                     placeholder="${anilist.has_token ? '已保存（留空保留现有 Token）' : '粘贴 AniList OAuth Token 以同步进度'}" />
            </div>
            <div class="field-group" style="margin-bottom:0;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
                <label class="field-label" for="trk-kitsu-token" style="margin:0;">
                  Kitsu Access Token
                  ${kitsu.has_token ? `<span class="badge badge-green" style="margin-left:6px;">已保存 ${esc(kitsu.access_token_masked || '')}</span>` : ''}
                </label>
                <label class="switch" title="启用 Kitsu 同步">
                  <input type="checkbox" id="trk-kitsu-enabled" ${kitsu.enabled ? 'checked' : ''} />
                  <span class="switch-track"></span>
                </label>
              </div>
              <input id="trk-kitsu-token" class="input" type="password" value=""
                     placeholder="${kitsu.has_token ? '已保存（留空保留现有 Token）' : '粘贴 Kitsu Access Token'}" />
            </div>
          </div>
          <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-secondary btn-sm" id="trk-save-btn">保存追踪配置</button>
            ${(anilist.has_token || kitsu.has_token) ? `
              <button type="button" class="btn btn-ghost btn-sm" id="trk-clear-tokens-btn" style="color:var(--red);">清除已存 Token</button>
            ` : ''}
          </div>
        </section>

        <!-- 6. 系统健康与局域网访问 -->
        <section class="settings-group" data-pane="system" data-search-keywords="系统健康 局域网 LAN 回环 127.0.0.1 Token 无线传书 访问地址">
          <div class="settings-group-head">
            <div>
              <h2 class="settings-group-title">系统健康与局域网连接</h2>
              <p class="settings-group-desc">iPad Safari / WKWebView 可直接访问同一局域网下的本地服务地址。</p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="copy-lan-url">
              ${iconHtml('globe', 'icon-sm')}<span>复制访问地址</span>
            </button>
          </div>
          <div class="health-kv">
            <div class="health-cell"><div class="health-k">引擎版本</div><div class="health-v">${esc(health.version || 'yejian v6')}</div></div>
            <div class="health-cell"><div class="health-k">当前访问地址</div><div class="health-v">${esc(window.location.origin)}</div></div>
            <div class="health-cell"><div class="health-k">局域网模式</div><div class="health-v">${health.lan_mode ? '已开启（带 Token 鉴权）' : '仅当前设备可用'}</div></div>
            <div class="health-cell"><div class="health-k">数据目录</div><div class="health-v">${esc(health.data_dir || '本地默认目录')}</div></div>
            <div class="health-cell"><div class="health-k">藏书 / 扩展源</div><div class="health-v">${formatNumber(health.book_count ?? store.books.length)} 册 · ${formatNumber(health.source_count ?? store.sources.length)} 个源</div></div>
            <div class="health-cell"><div class="health-k">AI 翻译引擎</div><div class="health-v">${health.translator_ready ? '已就绪' : '待配置 API Key'}</div></div>
          </div>
        </section>
      </div>

      <footer class="sumi-quiet-footer" aria-label="Sumi">
        ${frogInteractiveArt('reading', { size: 'mini', label: 'Sumi' })}
        <span>Sumi</span>
      </footer>
    </section>
  `;

  // v7.4 iPadOS 分组内嵌卡片：将每组 settings-group-head 之后的内容整体包入卡身
  container.querySelectorAll('.settings-group').forEach((group) => {
    const head = group.querySelector(':scope > .settings-group-head');
    if (!head) return;
    const body = document.createElement('div');
    body.className = 'settings-group-body';
    let node = head.nextSibling;
    while (node) {
      const next = node.nextSibling;
      body.appendChild(node);
      node = next;
    }
    group.appendChild(body);
  });

  // ── 二级分组路由 + 首页快捷开关双向联动 + 跨页即时搜索 ──
  const viewRoot = container.querySelector('#settings-view-root');
  const subBar = container.querySelector('#settings-subbar');
  const subTitle = container.querySelector('#settings-sub-title');
  const subBack = container.querySelector('#settings-sub-back');
  const quickFrog = container.querySelector('#set-quick-frog');
  const quickNight = container.querySelector('#set-quick-night');
  const quickIncognito = container.querySelector('#set-quick-incognito');
  const realFrog = container.querySelector('#set-milkfrog-skin');
  const realNight = container.querySelector('#set-night-override');
  const realIncognito = container.querySelector('#set-incognito-toggle');
  let activePane = null;

  const refreshNavSummaries = () => {
    const appVal = container.querySelector('#nav-val-appearance');
    if (appVal) appVal.textContent = appearanceSummary();
    const trVal = container.querySelector('#nav-val-translate');
    if (trVal) trVal.textContent = translateSummary();
    if (quickFrog) quickFrog.checked = isMilkFrogSkin();
    if (realFrog) realFrog.checked = isMilkFrogSkin();
    if (quickNight) quickNight.checked = Boolean(store.appSettings.night_override);
    if (realNight) realNight.checked = Boolean(store.appSettings.night_override);
    if (quickIncognito) quickIncognito.checked = Boolean(store.incognito);
    if (realIncognito) realIncognito.checked = Boolean(store.incognito);
  };

  const openPane = (paneId, titleText) => {
    activePane = paneId || null;
    if (!viewRoot) return;
    if (activePane) {
      viewRoot.classList.remove('is-settings-index', 'is-settings-searching');
      viewRoot.classList.add('is-settings-subpage');
      if (subBar) subBar.hidden = false;
      if (subTitle && titleText) subTitle.textContent = titleText;
      container.querySelectorAll('.settings-group').forEach((g) => {
        const match = g.dataset.pane === activePane;
        g.hidden = !match;
        if (match) g.querySelectorAll('.settings-row').forEach((r) => { r.hidden = false; });
      });
      container.closest('#view-root')?.scrollTo({ top: 0, behavior: 'instant' });
      window.scrollTo?.({ top: 0, behavior: 'instant' });
    } else {
      viewRoot.classList.remove('is-settings-subpage', 'is-settings-searching');
      viewRoot.classList.add('is-settings-index');
      if (subBar) subBar.hidden = true;
      refreshNavSummaries();
      container.closest('#view-root')?.scrollTo({ top: 0, behavior: 'instant' });
      window.scrollTo?.({ top: 0, behavior: 'instant' });
    }
  };

  container.querySelectorAll('[data-open-pane]').forEach((btn) => {
    btn.addEventListener('click', () => {
      haptic('light');
      openPane(btn.dataset.openPane, btn.dataset.paneTitle || btn.textContent.trim());
    });
  });

  subBack?.addEventListener('click', () => {
    haptic('light');
    openPane(null);
  });

  // ── 1. 主题与外观事件 ──
  container.querySelectorAll('[data-set-theme]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const themeId = btn.dataset.setTheme;
      const targetColor = THEME_ITEMS.find((t) => t.id === themeId)?.bg;
      await crossfadeTheme(async () => {
        await updateAppSettings({ theme: themeId });
      }, targetColor);
      haptic('light');
      container.querySelectorAll('[data-set-theme]').forEach((b) => {
        const active = b.dataset.setTheme === themeId;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', String(active));
      });
      refreshNavSummaries();
    });
  });

  const handleNightToggle = async (checked) => {
    await updateAppSettings({ night_override: checked });
    haptic('light');
    refreshNavSummaries();
  };
  realNight?.addEventListener('change', (e) => handleNightToggle(e.target.checked));
  quickNight?.addEventListener('change', (e) => handleNightToggle(e.target.checked));

  const handleFrogSkinToggle = (on, anchorEl) => {
    crossfadeTheme(() => setMilkFrogSkin(on));
    const card = container.querySelector('#frog-skin-card');
    const pill = container.querySelector('#frog-skin-pill');
    const preview = container.querySelector('#frog-skin-preview');
    const quickIcon = container.querySelector('#quick-frog-icon');
    card?.classList.toggle('is-active', on);
    if (pill) pill.textContent = on ? '已开启' : '专属皮肤';
    refreshNavSummaries();
    haptic(on ? 'medium' : 'light');
    const targetIcon = anchorEl || preview;
    if (on && targetIcon) {
      targetIcon.innerHTML = milkFrogMark('laughing');
      targetIcon.classList.add('is-convulse');
      if (!prefersReducedMotion()) {
        burstParticles(targetIcon, { count: 12, colors: ['#FFCA41', '#80AF5F', '#F76051', '#FFF0BE'], spread: 40, duration: 720, shape: 'dot' });
      }
      window.setTimeout(() => {
        if (!targetIcon.isConnected) return;
        targetIcon.classList.remove('is-convulse');
        targetIcon.innerHTML = milkFrogMark('serious');
        window.setTimeout(() => {
          if (targetIcon.isConnected) targetIcon.innerHTML = milkFrogMark('reading');
          if (preview && preview !== targetIcon && preview.isConnected) preview.innerHTML = milkFrogMark('reading');
          if (quickIcon && quickIcon !== targetIcon && quickIcon.isConnected) quickIcon.innerHTML = milkFrogMark('reading');
        }, 420);
      }, 540);
    } else {
      if (preview) { preview.classList.remove('is-convulse'); preview.innerHTML = milkFrogMark('reading'); }
      if (quickIcon) { quickIcon.classList.remove('is-convulse'); quickIcon.innerHTML = milkFrogMark('reading'); }
    }
  };
  realFrog?.addEventListener('change', (e) => handleFrogSkinToggle(Boolean(e.target.checked), container.querySelector('#frog-skin-preview')));
  quickFrog?.addEventListener('change', (e) => handleFrogSkinToggle(Boolean(e.target.checked), container.querySelector('#quick-frog-icon')));

  bindIconSettings(container);
  bindFrogInteractions(container, { onHaptic: (style) => haptic(style) });

  const handleIncognitoToggle = async (checked) => {
    const next = await setGlobalIncognito(checked);
    haptic('light');
    refreshNavSummaries();
    showToast(next ? '已开启全局无痕阅读模式' : '已关闭全局无痕阅读模式', 'info', 1800);
  };
  realIncognito?.addEventListener('change', (e) => handleIncognitoToggle(e.target.checked));
  quickIncognito?.addEventListener('change', (e) => handleIncognitoToggle(e.target.checked));

  // 设置页跨页即时搜索：输入关键词时自动跨二级页展开匹配项，清空立刻回到清爽首页
  const searchHaystack = (el) => (
    `${el.textContent || ''} ${el.dataset?.searchKeywords || ''}`
  ).toLowerCase();
  const setSearchInput = container.querySelector('#settings-search-input');
  const setSearchClear = container.querySelector('#settings-search-clear');
  const setSearchEmpty = container.querySelector('#settings-search-empty');
  const applySettingsSearch = (rawQuery) => {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (setSearchClear) setSearchClear.hidden = !q;
    const groups = container.querySelectorAll('.settings-group');
    if (!q) {
      if (setSearchEmpty) setSearchEmpty.hidden = true;
      groups.forEach((g) => {
        g.hidden = activePane ? (g.dataset.pane !== activePane) : false;
        g.querySelectorAll('.settings-row').forEach((row) => { row.hidden = false; });
      });
      viewRoot?.classList.remove('is-settings-searching');
      viewRoot?.classList.toggle('is-settings-index', !activePane);
      viewRoot?.classList.toggle('is-settings-subpage', Boolean(activePane));
      return;
    }
    viewRoot?.classList.remove('is-settings-index', 'is-settings-subpage');
    viewRoot?.classList.add('is-settings-searching');
    let visibleGroups = 0;
    groups.forEach((group) => {
      const groupHaystack = searchHaystack(group);
      const headText = (
        (group.querySelector('.settings-group-head')?.textContent || '')
        + ' '
        + (group.dataset?.searchKeywords || '')
      ).toLowerCase();
      const rows = group.querySelectorAll('.settings-row');
      let anyRowMatch = false;
      rows.forEach((row) => {
        const match = headText.includes(q) || searchHaystack(row).includes(q);
        row.hidden = !match;
        if (match) anyRowMatch = true;
      });
      const nonRowMatch = headText.includes(q) || groupHaystack.includes(q);
      const groupMatch = anyRowMatch || nonRowMatch;
      if (groupMatch && !anyRowMatch) {
        rows.forEach((row) => { row.hidden = false; });
      }
      group.hidden = !groupMatch;
      if (groupMatch) visibleGroups += 1;
    });
    if (setSearchEmpty) setSearchEmpty.hidden = visibleGroups > 0;
  };
  let setSearchComposing = false;
  setSearchInput?.addEventListener('compositionstart', () => { setSearchComposing = true; });
  setSearchInput?.addEventListener('compositionend', (e) => {
    setSearchComposing = false;
    applySettingsSearch(e.target.value);
  });
  setSearchInput?.addEventListener('input', (e) => {
    if (!setSearchComposing) applySettingsSearch(e.target.value);
  });
  setSearchClear?.addEventListener('click', () => {
    if (setSearchInput) {
      setSearchInput.value = '';
      setSearchInput.focus();
    }
    applySettingsSearch('');
  });

  container.querySelectorAll('#set-def-tr-mode [data-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.mode;
      await updateAppSettings({ default_translate_mode: mode });
      container.querySelectorAll('#set-def-tr-mode [data-mode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.mode === mode);
      });
    });
  });

  // ── 2. AI 翻译配置与实测连接 ──
  let selectedProvider = trCfg.provider;
  let selectedStylePreset = trCfg.style_preset;

  const setProviderUi = (nextProv) => {
    selectedProvider = normalizeProvider(nextProv);
    container.querySelectorAll('#tr-provider-seg [data-provider]').forEach((b) => {
      b.classList.toggle('active', b.dataset.provider === selectedProvider);
    });
  };

  container.querySelectorAll('#tr-provider-seg [data-provider]').forEach((btn) => {
    btn.addEventListener('click', () => setProviderUi(btn.dataset.provider));
  });

  const setStylePresetUi = (nextPreset) => {
    selectedStylePreset = normalizeStylePreset(nextPreset);
    container.querySelectorAll('#tr-style-preset-group [data-style-preset]').forEach((b) => {
      const active = b.dataset.stylePreset === selectedStylePreset;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    });
  };

  container.querySelectorAll('#tr-style-preset-group [data-style-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setStylePresetUi(btn.dataset.stylePreset);
      haptic('light');
    });
  });

  container.querySelectorAll('[data-ai-tpl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tpl = AI_TEMPLATES.find((t) => t.id === btn.dataset.aiTpl);
      if (!tpl) return;
      setProviderUi(tpl.provider);
      container.querySelector('#tr-base-url').value = tpl.base_url;
      container.querySelector('#tr-model').value = tpl.model;
      container.querySelector('#tr-enabled').checked = true;
      haptic('light');
      showToast(`已填入「${tpl.label}」模板`, 'info');
    });
  });

  const collectTranslateForm = () => ({
    enabled: container.querySelector('#tr-enabled').checked,
    provider: selectedProvider,
    base_url: container.querySelector('#tr-base-url').value.trim(),
    api_key: container.querySelector('#tr-api-key').value.trim(), // 留空时后端自动保留旧 Key
    model: container.querySelector('#tr-model').value.trim(),
    target_lang: container.querySelector('#tr-target-lang').value,
    source_lang: container.querySelector('#tr-source-lang').value,
    style_preset: selectedStylePreset,
    style_prompt: container.querySelector('#tr-style-prompt').value.trim(),
    prefetch_ahead: Math.max(0, Math.min(6, Number(container.querySelector('#tr-prefetch').value) || 0)),
    max_image_edge: Math.max(800, Math.min(3200, Number(container.querySelector('#tr-max-edge').value) || 1600)),
    strip_aspect_threshold: trCfgRes?.strip_aspect_threshold ?? 2.4,
    timeout_secs: trCfg.timeout_secs,
    auto_compact_overflow: Boolean(container.querySelector('#tr-auto-compact')?.checked),
    skip_readable_hanzi: Boolean(container.querySelector('#tr-skip-hanzi')?.checked),
    smart_sfx_style: Boolean(container.querySelector('#tr-smart-sfx')?.checked),
  });

  container.querySelector('#tr-save-btn')?.addEventListener('click', async () => {
    const payload = collectTranslateForm();
    const saved = await api.putTranslateConfig(payload);
    if (saved && typeof saved === 'object') store.translateConfig = saved;
    haptic('success');
    showToast('AI 翻译配置已保存', 'success');
    renderSettingsView(container, actions);
  });

  container.querySelector('#tr-test-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const host = container.querySelector('#tr-test-result');
    btn.disabled = true;
    host.innerHTML = `<div class="diag-card"><span class="spinner"></span><div class="diag-copy"><div class="diag-title">正在实测大模型连接…</div><p class="diag-msg">向配置的视觉模型发送连通性探针，请稍候。</p></div></div>`;
    try {
      const res = await api.testTranslateConnection(collectTranslateForm());
      const ok = res?.ok !== false && !res?.error;
      const detail = res?.message || res?.reply || (res?.latency_ms ? `连接正常 · 往返延迟 ${res.latency_ms}ms` : '连接测试成功，模型响应正常');
      host.innerHTML = `
        <div class="diag-card ${ok ? '' : 'is-error'}">
          <div class="diag-copy">
            <div class="diag-title">${ok ? '连接成功' : '连接失败'}</div>
            <p class="diag-msg">${esc(detail)}</p>
          </div>
        </div>
      `;
    } catch (err) {
      host.innerHTML = `
        <div class="diag-card is-error">
          <div class="diag-copy">
            <div class="diag-title">连接测试未通过</div>
            <p class="diag-msg">${esc(err?.message || '请核对 Base URL、API Key 与模型名称是否匹配所选协议。')}</p>
          </div>
        </div>
      `;
    } finally {
      btn.disabled = false;
    }
  });

  container.querySelector('#tr-clear-cache-btn')?.addEventListener('click', () => {
    openModal({
      title: '清空翻译缓存',
      bodyHtml: `<p style="margin:0;">确定要清空所有已缓存的 AI 译页记录吗？你的原漫画文件、各作品「术语表（Glossary）」与「角色人设记忆」不会被删除。</p>`,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
        <button type="button" class="btn btn-danger" id="confirm-clear-tr">确认清空</button>
      `,
      onMount: (panel, close) => {
        panel.querySelector('#confirm-clear-tr')?.addEventListener('click', async () => {
          const res = await api.clearTranslateCache();
          close();
          const clearedCount = res?.cleared_pages ?? res?.cleared;
          showToast(`已清空翻译缓存${clearedCount !== undefined ? `（${clearedCount} 页）` : ''}`, 'success');
          renderSettingsView(container, actions);
        });
      },
    });
  });

  // ── 3. 下载队列 ──
  const dlBarHost = container.querySelector('#settings-downloads-bar');
  if (dlBarHost) bindDownloadProBar(dlBarHost);
  const dlHost = container.querySelector('#settings-downloads-host');
  if (dlHost) bindDownloadButtons(dlHost);

  container.querySelector('#dl-refresh-btn')?.addEventListener('click', async () => {
    const fresh = await fetchFreshDownloadTasks(api);
    updateDownloadsInSettings(fresh);
    showToast('下载队列已刷新', 'info', 1400);
  });

  // ── 4. 存储空间清理 ──
  container.querySelector('#storage-clean-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api.cleanCache();
      haptic('success');
      showToast(`已释放 ${formatBytes(res?.freed_bytes || 0)}（清理 ${res?.cleaned_items || 0} 项临时缓存）`, 'success');
      const [freshStorage, freshHealth] = await Promise.all([
        api.getStorageBreakdown({ silent: true }).catch(() => null),
        api.getHealth().catch(() => store.health),
      ]);
      if (freshHealth) store.health = freshHealth;
      const host = container.querySelector('#settings-storage-host');
      if (host && freshStorage) host.innerHTML = renderStorageHtml(freshStorage, store.health);
    } finally {
      btn.disabled = false;
    }
  });

  // ── 5. 备份与恢复 ──
  container.querySelector('#migration-import')?.addEventListener('click', () => openMigrationImport(actions));
  container.querySelector('#backup-export-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api.exportBackup();
      const exportedPath = res?.path || '';
      const fileName = res?.file_name || `yejian-backup-${new Date().toISOString().slice(0, 10)}.zip`;
      if (exportedPath) lastExportedBackupPath = exportedPath;

      let shareErrorMsg = '';
      if (bridge.isIosNative() && exportedPath) {
        try {
          await bridge.shareFile(exportedPath, fileName);
        } catch (shareErr) {
          shareErrorMsg = shareErr?.message || '系统分享面板打开失败';
        }
      }

      const outHost = container.querySelector('#backup-export-result');
      if (outHost) {
        outHost.innerHTML = `
          <div class="diag-card">
            <div class="diag-copy">
              <div class="diag-title">备份已导出：${esc(fileName)}</div>
              <p class="diag-msg">
                包含 ${formatNumber(res?.books_exported ?? 0)} 册记录 · ${esc(formatBytes(res?.size_bytes ?? 0))}
                ${exportedPath ? ` · 保存位置：${esc(exportedPath)}` : ''}
              </p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="bk-open-exported-preview">预览恢复</button>
          </div>
        `;
        outHost.querySelector('#bk-open-exported-preview')?.addEventListener('click', () => {
          openBackupRestoreModal(actions, exportedPath);
        });
      }
      if (shareErrorMsg) {
        haptic('warning');
        showToast(`备份已导出，但系统分享失败：${shareErrorMsg}`, 'error', 4200);
      } else {
        haptic('success');
        showToast(`已导出备份：${fileName}`, 'success');
      }
    } finally {
      btn.disabled = false;
    }
  });

  container.querySelector('#backup-restore-btn')?.addEventListener('click', () => {
    openBackupRestoreModal(actions, lastExportedBackupPath);
  });

  container.querySelector('#trk-save-btn')?.addEventListener('click', async () => {
    const anilistToken = container.querySelector('#trk-anilist-token').value.trim();
    const kitsuToken = container.querySelector('#trk-kitsu-token').value.trim();
    const anilistEnabled = container.querySelector('#trk-anilist-enabled').checked || Boolean(anilistToken);
    const kitsuEnabled = container.querySelector('#trk-kitsu-enabled').checked || Boolean(kitsuToken);
    const payload = {
      anilist: { enabled: anilistEnabled },
      kitsu: { enabled: kitsuEnabled },
    };
    if (anilistToken) payload.anilist.access_token = anilistToken;
    if (kitsuToken) payload.kitsu.access_token = kitsuToken;
    await api.putTrackers(payload);
    haptic('success');
    showToast('进度追踪配置已保存', 'success');
    renderSettingsView(container, actions);
  });

  container.querySelector('#trk-clear-tokens-btn')?.addEventListener('click', async () => {
    await api.putTrackers({
      anilist: { enabled: false, clear_token: true },
      kitsu: { enabled: false, clear_token: true },
    });
    showToast('已清除外部追踪 Token', 'info');
    renderSettingsView(container, actions);
  });

  // ── 6. 复制局域网地址 ──
  container.querySelector('#copy-lan-url')?.addEventListener('click', async () => {
    const url = window.location.origin;
    try {
      await navigator.clipboard.writeText(url);
      showToast(`已复制访问地址：${url}`, 'success');
    } catch {
      showToast(`请手动复制：${url}`, 'info');
    }
  });
}

function openBackupRestoreModal(actions, initialPath = '') {
  let selectedFile = null;
  let stagedPath = '';
  let previewOk = false;

  openModal({
    title: '预览并恢复备份',
    sheet: true,
    wide: true,
    bodyHtml: `
      <p class="text-muted" style="margin:0 0 12px;font-size:13px;">
        选择 Sumi 或旧版导出的 ZIP 备份（或 Mangayomi JSON 备份），先由后端安全解析预览差异与警告，确认后再执行恢复。
      </p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
        <button type="button" class="btn btn-secondary btn-sm" id="bk-pick-file">
          ${iconHtml('upload', 'icon-sm')}<span>上传备份文件 (.zip / .json)</span>
        </button>
        <button type="button" class="btn btn-primary btn-sm" id="bk-run-preview">生成恢复预览</button>
      </div>
      <div class="field-group">
        <label class="field-label" for="bk-path-input">或输入服务端备份文件路径</label>
        <input id="bk-path-input" class="input" type="text" value="${esc(initialPath || '')}"
               placeholder="例如：.../backups/yejian-backup-xxxx.zip" />
      </div>
      <div id="bk-file-badge" style="margin-bottom:10px;"></div>
      <div id="bk-preview-host"></div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="bk-confirm-restore" disabled>确认恢复</button>
    `,
    onMount: (panel, close) => {
      const pathInput = panel.querySelector('#bk-path-input');
      const fileBadge = panel.querySelector('#bk-file-badge');
      const previewHost = panel.querySelector('#bk-preview-host');
      const confirmBtn = panel.querySelector('#bk-confirm-restore');

      const runPreview = async () => {
        const pathVal = pathInput.value.trim();
        const target = selectedFile || pathVal;
        if (!target) {
          showToast('请先选择备份文件或输入服务端备份路径', 'error');
          return;
        }
        previewOk = false;
        stagedPath = '';
        confirmBtn.disabled = true;
        previewHost.innerHTML = `<div class="diag-card"><span class="spinner"></span><div class="diag-copy"><div class="diag-title">正在校验并分析备份内容…</div></div></div>`;
        try {
          const res = await api.previewBackup(target);
          const isValid = res?.valid !== false;
          stagedPath = res?.staged_path || '';
          previewOk = isValid;
          const warnings = Array.isArray(res?.warnings) ? res.warnings : [];
          const samples = Array.isArray(res?.sample_books) ? res.sample_books : [];
          previewHost.innerHTML = `
            <div class="diag-card ${isValid ? '' : 'is-error'}">
              <div class="diag-copy">
                <div class="diag-title">${isValid ? '备份校验通过，准备就绪' : '备份文件未通过校验'}</div>
                <p class="diag-msg">
                  格式：${esc(res?.format || res?.source || 'yejian')} ·
                  作品记录：${formatNumber(res?.book_count ?? res?.books ?? 0)} ·
                  设置项：${formatNumber(res?.settings_count ?? 0)} ·
                  章节关联：${formatNumber(res?.links_count ?? 0)}
                </p>
                ${samples.length ? `<p class="diag-msg" style="margin-top:4px;">示例作品：${esc(samples.slice(0, 5).join('、'))}</p>` : ''}
                ${warnings.length ? `<p class="diag-msg" style="margin-top:4px;color:var(--amber);">提示：${esc(warnings.join('；'))}</p>` : ''}
              </div>
            </div>
          `;
          confirmBtn.disabled = !isValid;
        } catch (err) {
          previewHost.innerHTML = `
            <div class="diag-card is-error">
              <div class="diag-copy">
                <div class="diag-title">预览备份失败</div>
                <p class="diag-msg">${esc(err?.message || '请检查文件是否为有效的 ZIP 或 JSON 备份。')}</p>
              </div>
            </div>
          `;
        }
      };

      panel.querySelector('#bk-pick-file')?.addEventListener('click', async () => {
        const picked = await bridge.pickFiles('backup', { multiple: false });
        if (picked?.kind === 'paths' && picked.paths?.[0]) {
          selectedFile = null;
          pathInput.value = picked.paths[0];
          fileBadge.innerHTML = `<span class="badge badge-accent">已选路径：${esc(picked.paths[0])}</span>`;
          await runPreview();
          return;
        }
        const file = picked?.files?.[0];
        if (!file) return;
        selectedFile = file;
        fileBadge.innerHTML = `<span class="badge badge-accent">已选文件：${esc(file.name)}（${esc(formatBytes(file.size))}）</span>`;
        await runPreview();
      });

      pathInput?.addEventListener('input', () => {
        if (selectedFile) {
          selectedFile = null;
          fileBadge.innerHTML = '';
        }
      });

      panel.querySelector('#bk-run-preview')?.addEventListener('click', runPreview);

      confirmBtn?.addEventListener('click', async () => {
        if (!previewOk) return;
        const restoreTarget = stagedPath || pathInput.value.trim() || selectedFile;
        if (!restoreTarget) return;
        confirmBtn.disabled = true;
        try {
          await api.restoreBackup(restoreTarget);
          close();
          haptic('success');
          showToast('备份已无损恢复，正在刷新书库…', 'success');
          actions?.refreshCurrentView?.();
        } catch {
          confirmBtn.disabled = false;
        }
      });

      if (initialPath) {
        runPreview();
      }
    },
  });
}
