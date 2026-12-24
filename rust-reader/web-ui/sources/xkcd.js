// Yejian/Venera source. xkcd by Randall Munroe, https://xkcd.com/
// Comics: CC BY-NC 2.5. See https://xkcd.com/license.html for usage terms.
const base = 'https://xkcd.com';
const pageSize = 40;
let archive, refreshedAt, strip;

function get(url) {
    const r = JSON.parse(__yejian.http(JSON.stringify({method: 'GET', url})));
    if (!r.ok || r.status !== 200 || r.cloudflare || !r.body) throw Error('xkcd GET failed');
    return r.body;
}

function catalogue() {
    if (!archive || Date.now() - refreshedAt > 3600000) {
        const links = JSON.parse(__yejian.htmlSelect(get(base + '/archive/'), 'a[href][title]'));
        const entries = links.filter(a => /^\/\d+\/$/.test(a.attrs.href) && a.text.trim())
            .map(a => ({key: a.attrs.href, title: a.text.trim(), url: base + a.attrs.href}));
        if (!entries.length) throw Error('Empty xkcd archive');
        // Move the featured strip before paginating so it appears only once.
        const featured = entries.findIndex(m => m.key === '/353/');
        if (featured > 0) entries.unshift(entries.splice(featured, 1)[0]);
        archive = entries;
        refreshedAt = Date.now();
    }
    return archive;
}

function paginate(entries, page) {
    const start = (page - 1) * pageSize;
    return {entries: entries.slice(start, start + pageSize), has_next_page: start + pageSize < entries.length};
}

// Each archive entry is a single-chapter book. Fetch metadata only when opened.
function comic(key) {
    const entry = catalogue().find(m => m.key === key);
    if (!entry) throw Error('Unknown xkcd strip');
    if (!strip || '/' + strip.num + '/' !== key) {
        const data = JSON.parse(get(entry.url + 'info.0.json'));
        if ('/' + data.num + '/' !== key || !data.title || !data.alt) throw Error('Invalid xkcd metadata');
        strip = data;
    }
    return {entry, strip};
}

registerSource({
    id: 'live.xkcd', name: 'xkcd', lang: 'en', baseUrl: base,
    listings: [{id: 'popular', name: 'Featured & archive'}],
    browse(listing, page) {
        return paginate(catalogue(), page);
    },
    search(query, page) {
        const q = query.trim().toLowerCase();
        const number = /^#?(\d+)$/.exec(q);
        const matches = catalogue().filter(m => m.title.toLowerCase().includes(q)
            || (number && m.key === '/' + number[1] + '/'));
        return paginate(matches, page);
    },
    manga(key) {
        const {entry, strip} = comic(key);
        const credit = 'xkcd by Randall Munroe · CC BY-NC 2.5 · ' + entry.url;
        return {...entry, title: strip.title, authors: ['Randall Munroe'], description: strip.alt + '\n\n' + credit};
    },
    chapters(key) {
        const {entry, strip} = comic(key);
        return [{key: String(strip.num), title: entry.title, chapter_number: strip.num, url: entry.url}];
    },
    pages(key, chapter) {
        const {strip} = comic(key);
        if (chapter !== String(strip.num) || !/^https:\/\/imgs\.xkcd\.com\/comics\/[\w.-]+\.(?:png|jpe?g|gif|webp)$/i.test(strip.img)) {
            throw Error('No supported xkcd image for this chapter');
        }
        return [strip.img];
    }
});
