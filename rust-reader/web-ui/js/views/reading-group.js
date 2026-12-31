// Source-provided group names are opaque. Do not split joint credits or
// infer an edition from a title, a chapter number, or a directory index.
export const groupName = chapter => String(chapter?.scanlator ?? '').trim();

export function groupOptions(rows, selected) {
  const counts = new Map();
  for (const ch of rows) {
    const name = groupName(ch);
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  if (!selected && counts.size < 2) return [];
  if (selected && !counts.has(selected)) counts.set(selected, 0);
  return [...counts].filter(([name]) => name).map(([name,count]) => ({name,count}));
}

export function groupChoice(rows, name) {
  if (!name) return null;
  const keys = rows.filter(c => groupName(c) === name).map(c => c.key);
  if (!keys.length || new Set(keys).size !== keys.length) throw Error('译组目录已变化，请刷新');
  return {name, chapter_keys:keys};
}

export function groupRows(rows, group) {
  if (!group?.name) return rows;
  const local = new Set(group.chapter_keys);
  return rows.filter(ch => ch.localBookId ? local.has(ch.key) : groupName(ch) === group.name);
}

// A checked catalogue can contain arrivals not yet seen in a detail view.
// Only supersede the older hints for keys actually covered by that check.
export function downloadGroupKeys({reading_group:group, follow}) {
  if (!group?.name) return null;
  const keys = new Set(group.chapter_keys);
  const checked = follow?.group;
  if (checked?.current && checked.name === group.name) {
    for (const key of follow.known_keys) keys.delete(key);
    for (const key of checked.keys) keys.add(key);
  }
  return keys;
}

// Never carry another translation's page, page count or anchor. On an
// explicit change prefer the last recorded chapter in that translation.
export function groupWork(rows, work, states = {}) {
  if (!work || rows.some(ch => ch.key === work.last_chapter_key)) return work;
  let key, updated = 0;
  for (const ch of rows) {
    const state = states[ch.key];
    if (state && !state.explicitly_unread && Number(state.updated_at) > updated) {
      key = ch.key;
      updated = Number(state.updated_at);
    }
  }
  return { ...work, last_chapter_key: key || null, last_page: 0, last_page_fraction: 0,
    last_page_count: 0, visual_anchor: null };
}
