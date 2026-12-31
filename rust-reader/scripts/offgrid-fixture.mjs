import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

export const identity = { source_id: 'js:offgrid.harbor', manga_key: 'harbor' };
export const title = '海灯纪事';
export const count = 6;
// Same title but no local copy: neither a title match nor a neighbor is a valid resume.
export const catalog = ['启航', '夜渡', '夜渡', '归港'].map((title, i) =>
  ({ key: 'c' + (i + 1), title, chapter_number: i + 1 }));
export const [first, alias, missing, last] = catalog;
export const downloads = [first, alias, last];

// Generate once: c1 and c2 use the exact same buffers, including captions.
export async function scenes(page) {
  const data = await page.evaluate(n => Array.from({ length: 2 * n }, (_, k) => {
    const i = k % n, night = k >= n;
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 1440;
    const c = canvas.getContext('2d');
    const sky = c.createLinearGradient(0, 0, 0, 950);
    sky.addColorStop(0, night ? '#142241' : '#557f97');
    sky.addColorStop(1, night ? '#917999' : '#ffb580');
    c.fillStyle = sky;
    c.fillRect(0, 0, 960, 1440);
    const x = night ? 745 - i * 109 : 190 + i * 105;
    c.fillStyle = night ? '#eaefdc' : '#ffe5a9';
    c.beginPath();
    c.arc(x, 640 - 290 * Math.sin((i + 1) * .48), night ? 92 : 146, 0, 2 * Math.PI);
    c.fill();
    for (let j = 0; j < 3; j++) {
      c.fillStyle = ['#505474', '#364763', '#1c3047'][j];
      c.beginPath();
      c.moveTo(0, 930);
      for (let t = 0; t <= 960; t += 5)
        c.lineTo(t, 676 + j * 89 + 83 * Math.sin(t / 175 + j + k) + 20 * Math.sin(t / 42 + i));
      c.lineTo(960, 930);
      c.fill();
    }
    c.fillStyle = night ? '#283353' : '#3b6476';
    c.fillRect(0, 912, 960, 528);
    c.fillStyle = '#ffdfad99';
    for (let j = 0; j < 38; j++)
      c.fillRect(x - 72 + Math.sin(j * 21) * 58, 918 + 11 * j, 55 + (j * 47) % 113, 3);
    c.translate(160 + 120 * i, 1030 + 64 * Math.sin(i));
    c.fillStyle = '#fff0ce';
    c.beginPath();
    c.moveTo(0, -250); c.lineTo(115, -20); c.lineTo(0, -20); c.fill();
    c.fillStyle = '#13283d';
    c.fillRect(-7, -271, 7, 271);
    c.beginPath();
    c.moveTo(-120, 0); c.lineTo(144, 0); c.lineTo(108, 44); c.lineTo(-86, 44); c.fill();
    c.resetTransform();
    c.fillStyle = '#fff6dd';
    c.font = 'bold 54px serif';
    c.fillText('海 灯 纪 事', 60, 112);
    c.font = '36px sans-serif';
    c.fillText((night ? '月 港' : '潮 声') + '     /     0' + (i + 1), 64, 1360);
    return canvas.toDataURL('image/png').split(',')[1];
  }), count);
  return data.map(s => Buffer.from(s, 'base64'));
}

export async function fixture(page) {
  const art = await scenes(page);
  const png = (key, i) => art[(key === last.key ? count : 0) + i];
  const online = new Set(), blocked = [];
  let disconnected = false, directoryOnly = false;
  // Keep a tripwire on the socket. No content after disconnect; even failed
  // Rust-side attempts count. Both QuickJS methods must use actual HTTP.
  const server = createServer((req, res) => {
    const path = new URL(req.url, base).pathname;
    if (disconnected && !(directoryOnly && path === '/chapters')) {
      blocked.push(path.split('/')[1] || 'other');
      res.destroy();
      return;
    }
    online.add(path);
    const json = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (path === '/chapters') return json([...catalog].reverse());
    const [, kind, key, file] = path.split('/');
    if (downloads.some(ch => ch.key === key)) {
      if (kind === 'pages') return json(Array.from({ length: count }, (_, i) =>
        base + '/image/' + key + '/' + i + '.png'));
      const index = Number(file?.split('.')[0]);
      if (kind === 'image' && file === index + '.png' && index >= 0 && index < count)
        return res.writeHead(200, { 'Content-Type': 'image/png' }).end(png(key, index));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const script = [
    'function get(path){',
    ' const r=JSON.parse(__yejian.http(JSON.stringify({url:"' + base + '"+path,method:"GET"})));',
    ' if(r.status!==200) throw Error("offline"); return JSON.parse(r.body);',
    '}',
    'registerSource({id:"offgrid.harbor",name:"海灯",lang:"zh",version:"1.0.0",baseUrl:"' + base + '",',
    ' manga(){return ' + JSON.stringify({ key: identity.manga_key, title, viewer: 'ltr' }) + '},',
    ' search(){return {entries:[this.manga()],has_next_page:false}},',
    ' chapters(){return get("/chapters")},pages(m,c){return get("/pages/"+c)}',
    '});',
  ].join('\n');
  return {
    script, png, blocked,
    allowDirectory() { directoryOnly = true; },
    disconnect() {
      assert(online.has('/chapters'), 'QuickJS catalog not observed');
      for (const { key } of downloads) {
        assert(online.has('/pages/' + key), 'QuickJS table not observed: ' + key);
        for (let i = 0; i < count; i++) {
          const path = '/image/' + key + '/' + i + '.png';
          assert(online.has(path), 'download not observed: ' + path);
        }
      }
      disconnected = true;
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
