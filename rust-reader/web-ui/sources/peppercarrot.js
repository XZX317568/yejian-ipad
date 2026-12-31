// Yejian/Venera source. Pepper&Carrot by David Revoy, https://www.peppercarrot.com/
// Author-hosted editions, Creative Commons Attribution 4.0 (CC BY 4.0).
const chinese = false;
const base = 'https://www.peppercarrot.com';
const language = chinese ? 'cn' : 'en';
const index = base + '/' + language + '/webcomics/peppercarrot.html';
let cached, refreshedAt;

function get(url) {
    const r = JSON.parse(__yejian.http(JSON.stringify({method: 'GET', url})));
    if (!r.ok || r.status !== 200 || r.cloudflare || !r.body) throw Error('Pepper&Carrot GET failed');
    return r.body;
}

function select(html, css) {
    return JSON.parse(__yejian.htmlSelect(html, css));
}

function catalogue() {
    if (!cached || Date.now() - refreshedAt > 3600000) {
        const html = get(index);
        const title = __yejian.htmlText(html, 'title').split(' - ')[0].trim();
        const episodes = [];
        for (const a of select(html, 'figcaption a[href]')) {
            const match = (chinese ? /^第\s*(\d+)\s*集\s*[：:]/ : /^Episode (\d+): /).exec(a.text);
            const url = a.attrs.href;
            if (match && url.startsWith(base + '/' + language + '/webcomic/')
                && /^[\w-]+\.html$/.test(url.slice((base + '/' + language + '/webcomic/').length))) {
                episodes.push({key: url, url, title: a.text, chapter_number: Number(match[1])});
            }
        }
        if (!title || !episodes.length) throw Error('Invalid Pepper&Carrot catalogue');
        episodes.sort((a, b) => a.chapter_number - b.chapter_number);
        const cover = select(html, 'figure img[src]').map(item => item.attrs.src)
            .find(src => src && src.startsWith(base + '/cache/gfx_Pepper-and-Carrot_') && src.endsWith('.jpg'));
        const series = {
            key: index, title, url: index, viewer:'ltr', cover_url:cover, authors: ['David Revoy'],
            description: 'Pepper&Carrot by David Revoy · CC BY 4.0 · ' + index
        };
        cached = {series, episodes};
        refreshedAt = Date.now();
    }
    return cached;
}

registerSource({
    id: chinese ? 'live.peppercarrot-zh' : 'live.peppercarrot',
    name: chinese ? '小辣椒与萝卜头' : 'Pepper&Carrot',
    lang: chinese ? 'zh-Hans' : 'en', baseUrl: base,
    listings: [{id: 'popular', name: chinese ? '简体中文' : 'English webcomic'}],
    browse(listing, page) {
        return page === 1 ? [catalogue().series] : [];
    },
    search(query, page) {
        if (page !== 1) return [];
        const {series, episodes} = catalogue();
        const q = query.trim().toLowerCase();
        return series.title.toLowerCase().includes(q) || episodes.some(c => c.title.toLowerCase().includes(q))
            ? [series] : [];
    },
    manga(key) {
        if (key !== index) throw Error('Unknown Pepper&Carrot series');
        return catalogue().series;
    },
    chapters(key) {
        if (key !== index) throw Error('Unknown Pepper&Carrot series');
        return catalogue().episodes;
    },
    pages(key, chapter) {
        const episode = this.chapters(key).find(c => c.key === chapter);
        if (!episode) throw Error('Unknown Pepper&Carrot episode');
        const html = get(episode.url);
        const prefix = chinese ? '第' + episode.chapter_number + '集' : 'Episode ' + episode.chapter_number + ':';
        if (!__yejian.htmlText(html, 'title').startsWith(prefix)) {
            throw Error('Unexpected Pepper&Carrot episode');
        }
        // Keep document order, including extras. File names and page numbers vary.
        const pages = [];
        const images = select(html, '.webcomic-page img[src], img[title^="Page "][src]');
        for (const {attrs} of images) {
            const {src, title = '', alt = ''} = attrs;
            if (!src.startsWith(base + '/0_sources/')) continue;
            if (chinese && /页眉|封面|第\s*0+\s*页/.test(title + ' ' + alt)) continue;
            const file = src.split('/').pop();
            if (!/\.(?:jpe?g|png|webp)$/i.test(file)) continue;
            if (/\b(?:cover|header)\b/i.test(title) || /^(?:cover|header)\b/i.test(alt)) continue;
            if (/^Page 0+$/i.test(title) || /(?:P00|(?:^|[-_])(?:cover|header))[-_.]/i.test(file)) continue;
            pages.push(src);
        }
        if (!pages.length) throw Error('No Pepper&Carrot story pages');
        return pages;
    }
});
