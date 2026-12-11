/* ==========================================================================
   页间 v6.7 · 下载队列统计与批量操作辅助模块（Komikku / Mihon Pro 控制）
   - 状态归一化与分组统计：active / failed / completed
   - 批量重试失败任务、批量清理已完成记录（严格复用现有后端路由）
   ========================================================================== */

import { api, getAuthToken } from '../api.js';

export const DOWNLOAD_FILTERS = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'active', label: '进行中' },
  { id: 'failed', label: '失败' },
  { id: 'completed', label: '已完成' },
]);

/**
 * 将后端下载任务状态归一化到三大分组：active / failed / completed
 */
export function classifyDownloadStatus(status) {
  switch (String(status || '').trim().toLowerCase()) {
    case 'failed':
    case 'error':
      return 'failed';
    case 'completed':
    case 'done':
    case 'cancelled':
      return 'completed';
    default:
      return 'active';
  }
}

export function normalizeDownloadFilter(filter) {
  const key = String(filter || '').trim().toLowerCase();
  return DOWNLOAD_FILTERS.some((item) => item.id === key) ? key : 'all';
}

/**
 * 按状态分组并统计数量，供下载队列 Pro 控制条与详情页复用
 */
export function summarizeDownloadQueue(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const active = [];
  const failed = [];
  const completed = [];

  for (const task of list) {
    if (!task || typeof task !== 'object') continue;
    const bucket = classifyDownloadStatus(task.status);
    if (bucket === 'failed') failed.push(task);
    else if (bucket === 'completed') completed.push(task);
    else active.push(task);
  }

  return {
    all: list,
    active,
    failed,
    completed,
    counts: {
      all: list.length,
      active: active.length,
      failed: failed.length,
      completed: completed.length,
    },
  };
}

export function filterDownloadTasks(tasks, filter = 'all') {
  const summary = summarizeDownloadQueue(tasks);
  const key = normalizeDownloadFilter(filter);
  return summary[key] || summary.all;
}

export async function fetchFreshDownloadTasks(apiClient = api) {
  const fresh = await apiClient.getDownloads();
  return Array.isArray(fresh?.tasks) ? fresh.tasks : (Array.isArray(fresh) ? fresh : []);
}

/**
 * 批量重试所有失败任务（复用 POST /api/downloads/:id/action { action: "retry" }）
 */
export async function batchRetryFailedDownloads(tasks, apiClient = api) {
  const { failed } = summarizeDownloadQueue(tasks);
  if (!failed.length) {
    return { total: 0, succeeded: 0, failed: 0 };
  }

  let succeeded = 0;
  let failedCount = 0;

  for (const task of failed) {
    if (!task?.id) {
      failedCount += 1;
      continue;
    }
    try {
      await apiClient.downloadAction(task.id, 'retry', { silent: true });
      succeeded += 1;
    } catch {
      failedCount += 1;
    }
  }

  return {
    total: failed.length,
    succeeded,
    failed: failedCount,
  };
}

async function deleteDownloadRecord(id, apiClient = api) {
  if (typeof apiClient?.deleteDownload === 'function') {
    return apiClient.deleteDownload(id, { silent: true });
  }
  const headers = {};
  const token = getAuthToken();
  if (token) {
    headers['X-Yejian-Token'] = token;
  }
  const res = await fetch(`/api/downloads/${encodeURIComponent(String(id))}`, {
    method: 'DELETE',
    headers,
    credentials: 'same-origin',
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json().catch(() => ({ ok: true }));
}

/**
 * 批量清理已完成（含已取消）下载记录（复用后端 DELETE /api/downloads/:id）
 */
export async function batchClearCompletedDownloads(tasks, apiClient = api) {
  const { completed } = summarizeDownloadQueue(tasks);
  if (!completed.length) {
    return { total: 0, succeeded: 0, failed: 0 };
  }

  let succeeded = 0;
  let failedCount = 0;

  for (const task of completed) {
    if (!task?.id) {
      failedCount += 1;
      continue;
    }
    try {
      await deleteDownloadRecord(task.id, apiClient);
      succeeded += 1;
    } catch {
      failedCount += 1;
    }
  }

  return {
    total: completed.length,
    succeeded,
    failed: failedCount,
  };
}
