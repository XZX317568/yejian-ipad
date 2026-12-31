import { thumbnail, sampleWindow } from './reader-page-match.js';

// v1 只保存逻辑页、总页数和三组均值比较位。横线代表没有可靠细节，区别于无锚点的旧记录。
function bits(values) {
  if (!values) return null;
  const row = values.map(value => value > 0 ? 1 : -1);
  const light = row.filter(value => value > 0).length;
  return light >= 16 && light <= 240 ? row : null;
}

function fingerprint(image) {
  if (!image?.naturalWidth || !image.naturalHeight) return '-';
  try {
    const row = bits(thumbnail(image));
    if (!row) return '-';
    let hex = '';
    for (let i = 0; i < row.length; i += 4) {
      let nibble = 0;
      for (let j = i; j < i + 4; j++) nibble = nibble * 2 + Number(row[j] > 0);
      hex += nibble.toString(16);
    }
    return hex;
  } catch {
    return '-';
  }
}

export function visualAnchor(session) {
  const { currentPage: page, pages, onlineImages, preloadedImages } = session;
  const features = [-1, 0, 1].map(offset => {
    const index = page + offset;
    const mounted = onlineImages.get(index);
    const image = mounted?.ready && mounted.img.src === mounted.src
      ? mounted.img : preloadedImages?.get(pages[index]?.url);
    return fingerprint(image);
  });
  return ['v1', page, pages.length, ...features].join('.');
}

function unpack(hex) {
  if (hex === '-') return null;
  return bits(Float32Array.from({ length: 256 }, (_, i) =>
    parseInt(hex[i >> 2], 16) & (8 >> (i % 4)) ? 1 : -1));
}

export async function locateAnchor(anchor, urls, page, signal) {
  const uncertain = { page, confident: false };
  if (typeof anchor !== 'string' || anchor.length > 256) return uncertain;
  const [version, index, count, ...features] = anchor.split('.');
  if (version !== 'v1' || index !== String(page) || count !== String(urls.length)
      || features.length !== 3 || features.some(s => !/^(?:-|[0-9a-f]{64})$/.test(s))) return uncertain;
  const reference = features.map(unpack);
  if (!reference[1] || (!reference[0] && !reference[2])) return uncertain;
  const match = await sampleWindow(reference, urls, page, signal, bits);
  return match?.confident ? match : uncertain;
}
