// The entire device-local payload: no input, identity or result cache.
export function shelfHabitValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !Object.hasOwn(value, 'filter') ||
      !Object.hasOwn(value, 'offline') || !['all','reading','unread','done'].includes(value.filter) ||
      typeof value.offline !== 'boolean') throw new Error('无效的常用筛选');
  return {filter:value.filter, offline:value.offline};
}
export function parseShelfHabit(raw) {
  if (raw == null || raw === '') return null;
  return shelfHabitValue(typeof raw === 'string' ? JSON.parse(raw) : raw);
}
export const sameShelfHabit = (a,b) => !!a && !!b && a.filter === b.filter && a.offline === b.offline;
