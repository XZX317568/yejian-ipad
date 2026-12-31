import { api } from '../api.js';

const edition = ({source_id, source_name, manga}) => ({
  source_id, source_name:source_name || source_id, manga_key:manga.key, title:manga.title || manga.key,
});

// Persist only display metadata and source keys; never persist search response URLs or headers.
export async function rememberEditions({active,candidates=[]}, client=api) {
  const others = candidates.filter(c=>c.source_id !== active.source_id && c.manga?.key);
  if (!others.length) return;
  return client.linkEditions({
    origin:edition(active), active:edition(active), candidates:others.slice(0,128).map(edition),
    confirmed:false,
  });
}

export async function rememberSwitch({origin,active,candidates=[]}, client=api) {
  return client.linkEditions({
    origin:edition(origin),active:edition(active),candidates:candidates.slice(0,128).map(edition),confirmed:true,
  });
}

export function linkedReaderOptions(work, links) {
  const editions = links?.editions || [];
  const first = editions.find(e=>e.source_id+'::'+e.manga_key===links.stable_key) || work;
  return {
    stableSourceId:first.source_id,stableMangaKey:first.manga_key,
    sourceName:work.source_name || work.source_id,
    sourceManga:{key:work.manga_key,title:work.title,viewer:work.viewer},
    backupCandidates:editions.filter(e=>e.source_id!==work.source_id || e.manga_key!==work.manga_key)
      .map(e=>({source_id:e.source_id,source_name:e.source_name,manga:{key:e.manga_key,title:e.title}})),
  };
}

