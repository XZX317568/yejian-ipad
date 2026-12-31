import { localEditions } from './folio-offline.js';
import { localTarget, onlineTarget, changed } from './update-target.js';
import { validateResumePages } from './reader-failover.js';

const message = {
  state:'无法核对追更和阅读进度，请重试。',
  directory:'无法读取目录，请检查来源或打开章节。',
  pages:'这话暂时无法读取，已保留阅读位置。',
};

// No source traffic until the reader asks, and none for a matching download.
export async function prepareUpdate(card, {api,hidden,signal,isCurrent=()=>true}) {
  const {source_id:source, manga_key:manga, work_key:id} = card;
  const opts = {silent:true,fromUpdates:true,signal};
  function guard(state, active=signal) {
    if (active.aborted || !isCurrent()) throw Error('已取消');
    const ids = hidden();
    if (ids.has('online::'+id) || (state?.links?.stable_key && ids.has('online::'+state.links.stable_key))) {
      throw Error('作品已移出追更。');
    }
    return ids;
  }
  guard();
  const load = async (active=signal) => {
    const state = await api.getOnlineWorkState(source,manga,{...opts,signal:active})
      .catch(()=>{throw Error(message.state);});
    guard(state,active);
    return state;
  };
  const [state,books] = await Promise.all([load(),
    localEditions(api,signal).catch(()=>{throw Error('无法核对本机下载，请重试。');})]);
  const local = localTarget(card,state,books,guard(state));
  let directory, next = local;
  if (!next) {
    if (card.health === 'disabled') throw Error('这话未下载，请先启用来源。');
    directory = await api.getSourceChapters(source,manga,opts).catch(()=>{throw Error(message.directory);});
    guard(state);
    next = onlineTarget(card,state,directory);
  }

  // A slow response can arrive after A → B → A, a removal, or a page write.
  // Compare the published follow version and the actual position, not labels.
  const verify = async (active=signal) => {
    const fresh = await load(active);
    if (!fresh.follow || fresh.follow.revision !== state.follow.revision) throw Error(changed);
    const current = local ? localTarget(card,fresh,books,guard(fresh,active)) : onlineTarget(card,fresh,directory);
    if (!current || ['chapterKey','startPage','pageFraction','expectedPageCount','visualAnchor']
      .some(k => next[k] !== current[k]) || current.chapters.length !== next.chapters.length ||
      next.chapters.some((ch,i)=>ch.key !== current.chapters[i].key)) throw Error(changed);
  };
  if (!local) {
    await verify();
    const result = await api.getSourcePages(source,manga,next.chapterKey,{silent:true,signal})
      .catch(()=>{throw Error(message.pages);});
    guard(state);
    if (result?.source_id !== source || result.manga_key !== manga || result.chapter_key !== next.chapterKey ||
        !Array.isArray(result.pages)) throw Error(message.pages);
    validateResumePages(result.pages,next.startPage,next.expectedPageCount);
    const page = result.pages[next.startPage];
    if (!page?.url?.trim?.() && !page?.base64_data?.trim?.()) throw Error(message.pages);
    next.onlinePages = result.pages;
  }
  await verify();
  // The feed ticket ends here. The reader owns cancellation while a visual
  // confirmation is open and must recheck against this original selection.
  return {...next, verifyUpdate:verify};
}
