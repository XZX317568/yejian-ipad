export const JOURNAL_PREFIX = 'sumi.migration-progress.v1:';

// Keep the same public locator fields as the shelf store. Never journal signed
// URLs or credentials in browser storage, even temporarily.
function publicLocator(raw, opaque = false) {
  const value = String(raw ?? '').trim();
  if (/[\u0000-\u001f\u007f-\u009f\\]/.test(value)
    || /^(bearer |cookie:|authorization:|basic |token=|password=|apikey=)/i.test(value)) return '';
  const locator = value.split('#', 1)[0];
  const at = locator.indexOf('?');
  const path = at < 0 ? locator : locator.slice(0, at);
  const query = at < 0 ? '' : locator.slice(at + 1);
  let key = path;
  if (path.includes('://') || path.startsWith('//')) {
    try {
      const url = new URL(path.startsWith('//') ? `https:${path}` : path);
      if (!['https:', 'http:'].includes(url.protocol)) return '';
      url.username = url.password = '';
      key = url.href;
    } catch { return ''; }
  } else if (path.includes('@') || /^(data|javascript):/i.test(path)) return '';
  if (opaque) {
    if (raw !== value || key !== path || value.includes('#') || /^(?:file|vbscript):/i.test(value)) return '';
    if (at >= 0 && !query.split('&').every(pair => /^(?:id|mid|cid|manga_id|comic_id|chapter_id)=\d{1,20}$/.test(pair))) return '';
    return value;
  }
  const ids = [...new Set([...new URLSearchParams(query)].filter(([name, n]) =>
    /^(id|mid|cid|manga_id|comic_id|chapter_id)$/.test(name) && /^\d{1,20}$/.test(n))
    .map(([name, n]) => `${name}=${n}`))].sort();
  return ids.length ? `${key}?${ids.join('&')}` : key;
}

function slot(id, { chapter, source_id, manga_key, keep_position }) {
  return JSON.stringify([id, source_id, manga_key, chapter.key, chapter.volume, chapter.number, keep_position]);
}

export function createProgressOutbox({ storage, send, paused = () => false, interrupted = () => {}, now = Date.now }) {
  const queued = new Map();
  const draining = new Map();
  let latest = 0;
  try {
    for (const [key, json] of storage.read()) {
      if (!key?.startsWith(JOURNAL_PREFIX)) continue;
      let entry;
      try { entry = JSON.parse(json); } catch { continue; }
      if (typeof entry?.id !== 'string' || !Number.isSafeInteger(entry.payload?.chapter?.updated_ms)) continue;
      queued.set(key, { ...entry, durable: true });
      latest = Math.max(latest, entry.payload.chapter.updated_ms);
    }
  } catch { /* With DOM storage disabled, retry within this document. */ }

  function remove(key) {
    queued.delete(key);
    try { storage.remove(key); } catch { /* Replaying an acknowledged timestamp is safe. */ }
  }

  function stage(id, { chapter, source_id, manga_key, keep_position }) {
    if (paused()) return false;
    const opaque = source_id?.startsWith?.('aidoku:');
    const payload = {
      chapter: { ...chapter, key: publicLocator(chapter.key, opaque) },
      source_id: publicLocator(source_id), manga_key: publicLocator(manga_key, opaque),
      keep_position: Boolean(keep_position),
    };
    if (!payload.source_id || !payload.manga_key || (opaque && !payload.chapter.key)) return false;
    latest = Math.max(now(), latest + 1);
    payload.chapter.updated_ms = latest;
    const identity = slot(id, payload);
    const superseded = [];
    for (const [key, old] of queued) {
      if (slot(old.id, old.payload) !== identity) continue;
      payload.chapter.read ||= old.payload.chapter.read;
      payload.chapter.bookmarked ||= old.payload.chapter.bookmarked;
      superseded.push(key);
    }
    // Each capture owns its key. An older HTTP reply can never remove a newer capture,
    // even across tabs. Keep passive landings separate from explicit reading.
    const key = `${JOURNAL_PREFIX}${latest}:${crypto.getRandomValues(new Uint32Array(3)).join('.')}`;
    const entry = { id, payload, durable: false };
    try {
      entry.durable = storage.write(key, JSON.stringify({ id, payload }));
    } catch { /* Keep the previous durable snapshot and retry this one in memory. */ }
    queued.set(key, entry);
    for (const old of superseded) if (entry.durable || !queued.get(old).durable) remove(old);
    return entry.durable;
  }

  const hasPending = id => [...queued.values()].some(item => item.id === id);

  async function drain(id) {
    while (!paused()) {
      const next = [...queued].filter(([, item]) => item.id === id)
        .sort((a, b) => a[1].payload.chapter.updated_ms - b[1].payload.chapter.updated_ms)[0];
      if (!next) return true;
      const [key, item] = next;
      try {
        const res = await send(id, item.payload);
        if (res?.ok !== true) throw new Error('本机未确认进度');
        // The position was captured outside incognito. Do not treat a server
        // incognito skip as an acknowledgement; resume at the next read/foreground.
        if (res.skipped) return false;
        remove(key);
      } catch {
        if (!queued.has(key)) continue;
        interrupted(id, [...queued.values()].filter(entry => entry.id === id).every(entry => entry.durable));
        return false;
      }
    }
    return !hasPending(id);
  }

  function flush(id) {
    // Paused writes cannot establish that this book's server position is current.
    if (paused()) return id == null || !hasPending(id);
    if (id == null) return Promise.all([...new Set([...queued.values()].map(item => item.id))].map(flush));
    if (!draining.has(id)) {
      if (!hasPending(id)) return true;
      const done = drain(id).finally(() => draining.delete(id));
      draining.set(id, done);
    }
    return draining.get(id);
  }

  return { stage, flush };
}
