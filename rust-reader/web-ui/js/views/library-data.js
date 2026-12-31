// A failed read says nothing about the size of either shelf. Keep the last
// successful results in this document only. The reader updates store.books
// in place, so a second copy of those books would lose its latest progress.
import { api } from '../api.js';
import { store } from '../state.js';
import { waitForMigration } from './migration-progress.js';

let queryTicket = 0;
let loadedQuery;
let localFailed = false;
let positionsUnavailable = false;
let positionSyncIssue;
let lastOverview = null;

// An unacknowledged import may already be visible in the migration sheet.
// Only a fresh overview can update the outer shelf. The list is filtered and
// paginated, and neither the list nor the overview confirms a batch receipt.
let stopWatching;
export function watchLibraryRefresh(includeMigration, refresh) {
  stopWatching?.();
  if (!includeMigration) return;

  const route = store.route;
  const controller = new AbortController();
  // The shell scrolls to the top on reselect. Keep that behaviour and re-read
  // both shelves, even if a previous overview request is still in flight.
  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-nav]')?.dataset.nav === route) refresh();
  }, { capture: true, signal: controller.signal });

  // state.js swaps the single backdrop when navigating between sheets. Wait
  // for the last one to leave, including dismissal by swipe, Back or Escape.
  const root = typeof MutationObserver !== 'undefined' && document.getElementById('modal-root');
  let observer;
  if (root) {
    let needsOverview = false;
    observer = new MutationObserver(records => {
      for (const { removedNodes } of records) {
        for (const node of removedNodes) {
          if (node.querySelector?.('.migration-import-panel, #migration-works')) needsOverview = true;
        }
      }
      if (!needsOverview || root.firstElementChild) return;
      needsOverview = false;
      refresh({ skipFetch: !localFailed });
    });
    observer.observe(root, { childList: true });
  }

  const unsubscribe = store.subscribe(topic => {
    if (topic === 'route' && store.route !== route) stopWatching?.();
  });
  stopWatching = () => {
    controller.abort();
    observer?.disconnect();
    unsubscribe();
    stopWatching = null;
  };
}

// A stalled connection on one endpoint must eventually release the other
// shelf and the retry button. The API passes this signal through to fetch.
async function readShelf(request) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    return await request({ silent: true, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function localQuery() {
  const home = store.route === 'home';
  return {
    q: home ? '' : store.libraryQuery,
    category: home ? '' : store.libraryCategory,
    sort: home ? 'updated' : store.librarySort,
    includeTrash: false,
  };
}

// Imports and library_changed also refresh the store outside the view, then
// ask for a skipFetch draw. Carry the result of that read across those calls.
export async function refreshLibraryData(isCurrent = () => true) {
  const ticket = ++queryTicket;
  const route = store.route;
  const query = localQuery();
  const current = () => ticket === queryTicket && route === store.route && isCurrent();
  try {
    const data = await readShelf(opts => api.getLibrary(query, opts));
    if (!Array.isArray(data?.books) || data.books.some(book => !book?.id)) {
      throw new Error('无法读取本地书库');
    }
    if (current()) {
      store.books = data.books;
      positionsUnavailable = data.positions_unavailable === true;
      positionSyncIssue = data.position_sync_issue;
      store.categories = Array.isArray(data.categories) ? data.categories : [];
      store.trashCount = Number(data.trash_count) || 0;
      loadedQuery = query;
      localFailed = false;
    }
    return data;
  } catch (error) {
    if (current()) localFailed = true;
    throw error;
  }
}

async function readOverview(isCurrent) {
  // A reader exit queues its final progress before the skipFetch draw.
  await waitForMigration();
  if (!isCurrent()) return;
  const data = await readShelf(opts => api.getMigrationOverview(opts));
  if (!Number.isSafeInteger(data?.total) || data.total < 0 ||
      (data.recent != null && (!data.total || !data.recent.id))) {
    throw new Error('无法读取迁入书架');
  }
  return data;
}

async function readOnlineShelf(isCurrent) {
  if (typeof api.listOnlineWorks !== 'function') return [];
  try {
    const data = await readShelf(opts => api.listOnlineWorks({ inLibrary: true }, opts));
    if (!isCurrent()) return store.onlineWorks || [];
    const works = Array.isArray(data?.works) ? data.works : [];
    store.onlineWorks = works;
    return works;
  } catch {
    return Array.isArray(store.onlineWorks) ? store.onlineWorks : [];
  }
}

export async function loadLibraryShelves({ skipFetch, includeMigration, isCurrent }) {
  const reuseLocal = skipFetch && (loadedQuery || localFailed);
  const [, overview] = await Promise.allSettled([
    reuseLocal ? null : refreshLibraryData(isCurrent),
    includeMigration ? readOverview(isCurrent) : null,
    reuseLocal ? null : readOnlineShelf(isCurrent),
  ]);
  if (!isCurrent()) return;
  if (includeMigration && overview.status === 'fulfilled') lastOverview = overview.value;

  // Never present another search or category's cached books as matches.
  const { q, category } = localQuery();
  const sameFilter = q === (loadedQuery?.q ?? '') && category === (loadedQuery?.category ?? '');
  return {
    localBooks: sameFilter ? store.books : [],
    onlineWorks: Array.isArray(store.onlineWorks) ? store.onlineWorks : [],
    localFailed: localFailed || !loadedQuery || !sameFilter,
    positionsUnavailable,
    positionSyncIssue,
    migrated: includeMigration ? lastOverview : null,
    migrationFailed: overview.status === 'rejected',
  };
}
