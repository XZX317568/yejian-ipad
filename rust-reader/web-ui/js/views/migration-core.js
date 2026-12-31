const isCount = n => Number.isSafeInteger(n) && n >= 0;

// 只保存预览摘要。文件由本机服务按内容识别，不在前端解压或解析。
export class MigrationBatch {
  previews = [];
  busy = false;
  error = '';
  done = false;
  awaitingResult = false;
  plan = null;
  failedName = '';
  requiresPlan = false;
  skipped = 0;

  get locked() { return this.busy || this.done || this.awaitingResult; }

  get ready() {
    return !this.locked && !this.error && this.previews.length > 0
      && (!this.requiresPlan || this.plan !== null);
  }

  async append(files, preview, notify, forecast) {
    if (this.locked || !files.length) return;
    this.requiresPlan ||= Boolean(forecast);
    this.busy = true;
    this.error = '';
    this.plan = null;
    this.failedName = '';
    this.skipped = 0;
    try {
      if (files.length + this.previews.length > 4) throw new Error('一次最多选 4 份，请减少文件数量');
      for (const [i, file] of files.entries()) {
        this.failedName = file.name || '未命名备份';
        this.skipped = files.length - i - 1;
        if (!file.size || file.size > 128 * 1024 ** 2) throw new Error('文件为空或超过 128 MiB');
        notify(`正在读取第 ${this.previews.length + 1} 份 · ${this.failedName}`);
        const result = await preview(file);
        if (!result?.id?.trim?.() || !result.format || !Array.isArray(result.examples)
          || ![result.works, result.favorites, result.chapters].every(isCount)
          || !result.works) throw new Error('未取得完整预览');
        if (this.previews.some(p => p.id === result.id)) throw new Error('这份备份已经选过了');
        this.previews.push({ ...result, name: this.failedName });
      }
      this.failedName = '';
      if (this.requiresPlan) await this.calculate(forecast, notify);
    } catch (err) {
      this.error = err.message || '无法预览备份';
    } finally {
      this.busy = false;
    }
  }

  matches(result) {
    return result && [result.imported, result.merged, result.unchanged, result.total].every(isCount)
      && result.total > 0 && result.total >= result.imported
      && result.imported + result.merged + result.unchanged === this.previews.reduce((v, p) => v + p.works, 0);
  }

  finish(result) {
    if (!this.matches(result) || 'existing' in result || 'examples' in result) {
      throw new Error('未收到完整合并结果，请重新核对');
    }
    this.awaitingResult = false;
    this.done = true;
    return result;
  }

  async calculate(forecast, notify) {
    notify(this.awaitingResult ? '正在核对合并结果…' : '正在比对现有书架…');
    const result = await forecast(this.previews.map(p => p.id));
    if (this.awaitingResult && result?.committed) return this.finish(result.committed);
    if (!this.matches(result) || !isCount(result.existing) || !Array.isArray(result.examples)
      || result.existing + result.imported !== result.total) throw new Error('结果与所选文件不符，请重新核对');
    this.awaitingResult = false;
    this.plan = result;
  }

  async recalculate(forecast, notify) {
    if (this.busy || this.done || !this.previews.length) return;
    this.busy = true;
    this.requiresPlan = true;
    this.error = this.failedName = '';
    this.skipped = 0;
    this.plan = null;
    try { return await this.calculate(forecast, notify); }
    catch (err) { this.error = err.message || '无法核对合并结果'; }
    finally { this.busy = false; }
  }

  async remove(id, forecast, notify) {
    if (this.locked || !this.previews.some(p => p.id === id)) return;
    this.previews = this.previews.filter(p => p.id !== id);
    this.plan = null;
    // Removing a valid file must never silently clear a failed selection.
    if (this.failedName) return;
    if (!this.previews.length) { this.error = ''; return; }
    await this.recalculate(forecast, notify);
  }

  async commit(save) {
    if (!this.ready) return;
    this.busy = true;
    this.plan = null;
    try {
      const result = await save(this.previews.map((p) => p.id));
      return this.finish(result);
    } catch (err) {
      // Keep the exact ticket set until the server confirms a receipt or returns a fresh plan.
      this.awaitingResult = true;
      this.error = err.code === 'network_error' || !err.message
        ? '合并结果尚未确认，请重新核对' : err.message;
    } finally {
      this.busy = false;
    }
  }
}

const normalized = (value) => String(value || '').normalize('NFKC').toLowerCase().trim();
// Older libraries use "Komikku" as the stable name of this wire family.
export const formatName = format => format === 'Komikku' ? 'Mihon / Komikku' : format;
export const originNames = (work) => [...new Set(work.origins.flatMap(o => [formatName(o.format), o.source]).filter(Boolean))];

export function filterWorks(works, { query, origin, category, status }) {
  const q = normalized(query);
  return works.filter((w) => (!origin || originNames(w).includes(origin))
    && (!category || w.categories.includes(category))
    && (!q || [w.title, ...w.authors, ...w.categories].some((text) => normalized(text).includes(q)))
    && (!status || ({ favorite: w.favorite, read: w.read_count, bookmark: w.bookmark_count, progress: w.progress })[status]));
}

export function installedResults(report, sources) {
  const allowed = new Map(sources.map((source) => [source.id, source]));
  const rows = [];
  for (const result of report?.results || []) {
    const source = allowed.get(result.source_id);
    if (!source || source.enabled === false || source.installed === false) continue;
    for (const manga of result.entries || []) {
      if (manga.key?.trim?.() && manga.title) rows.push({ source, manga });
    }
  }
  return rows;
}

function numeric(value) {
  return value != null && String(value).trim() && Number.isFinite(Number(value)) ? Number(value) : null;
}

export function onlineChapters(response) {
  const chapters = (Array.isArray(response) ? response : response?.chapters || [])
    .filter((c) => c?.key?.trim?.())
    .map((c) => ({ ...c, chapter_number: numeric(c.chapter_number), volume_number: numeric(c.volume_number) }));
  // 部分来源最新话在前，阅读器按索引递增切到下一话。反转时保留番外的相对位置。
  const numbered = chapters.filter((c) => c.chapter_number != null);
  const first = numbered[0];
  const last = numbered.at(-1);
  if (first && (first.volume_number != null && last.volume_number != null && first.volume_number !== last.volume_number
    ? first.volume_number > last.volume_number : first.chapter_number > last.chapter_number)) chapters.reverse();
  return chapters;
}

// 只突出唯一、无冲突的候选。不同来源的 key 没有可比性，最终一律由用户点选。
export function resumeIndex(chapters, target, sameBinding) {
  if (!target) return -1;
  const compatible = (c) => (target.number == null || c.chapter_number == null || target.number === c.chapter_number)
    && (target.volume == null || c.volume_number == null || target.volume === c.volume_number);
  if (sameBinding) {
    const byKey = chapters.filter((c) => c.key === target.key);
    if (byKey.length) return byKey.length === 1 && compatible(byKey[0]) ? chapters.indexOf(byKey[0]) : -1;
  }
  if (target.number == null) return -1;
  const matches = chapters.filter((c) => c.chapter_number === target.number && c.volume_number === target.volume);
  if (target.volume == null && chapters.filter((c) => c.chapter_number === target.number).length !== 1) return -1;
  return matches.length === 1 ? chapters.indexOf(matches[0]) : -1;
}

// The work summary omits has_position. Chapter history distinguishes an actual
// page-one visit from a read flag imported without a saved position.
export function savedPosition(work) {
  const target = work.progress;
  if (!target?.key?.trim?.() || !Number.isSafeInteger(target.page) || target.page < 0
    || !Number.isSafeInteger(target.total) || target.total <= target.page
    || target.has_position === false) return null;
  const history = work.chapters.filter(ch => ch.key === target.key);
  if (history.length !== 1 || !(history[0].has_position ?? target.page > 0)
      || !samePosition(history[0], target)) return null;
  return target;
}

// Only a human can confirm that a different key with the same number is safe.
export function savedChapterIndex(chapters, target) {
  const exact = chapters.filter(ch => ch.key === target.key);
  if (exact.length !== 1) return -1;
  const [chapter] = exact;
  if ((target.volume ?? null) !== chapter.volume_number
    || (target.number ?? null) !== chapter.chapter_number) return -1;
  return chapters.indexOf(chapter);
}

export function samePosition(previous, current) {
  return ['key', 'number', 'volume', 'page', 'total', 'updated_ms', 'read', 'bookmarked']
    .every(key => previous[key] === current?.[key]);
}

export function migrationChapter(session, completed = false) {
  const prior = session.migrationChapter;
  return {
    key: session.chapterKey, title: session.chapterTitle,
    number: session.chapterNumber, volume: session.chapterVolume,
    page: session.currentPage, total: session.pages.length,
    read: Boolean(prior?.read || completed || session.currentPage === session.pages.length - 1),
    bookmarked: Boolean(prior?.bookmarked),
  };
}
