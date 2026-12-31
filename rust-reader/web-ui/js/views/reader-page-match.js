// 只在内存里比较低分辨率亮度；不上传画面，也不把比例当作命中证据。
export function thumbnail(image) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 16;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 16, 16);
  ctx.drawImage(image, 0, 0, 16, 16);
  const pixels = ctx.getImageData(0, 0, 16, 16).data;
  const values = Float32Array.from({ length: 256 }, (_, i) =>
    (pixels[i*4] + 2 * pixels[i*4+1] + pixels[i*4+2]) / 4);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const deviation = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
  if (deviation < 14 || values.filter(v => Math.abs(v - mean) > 24).length < 16) return null;
  return values.map(v => (v - mean) / deviation);
}

function score(a, b) {
  if (!a || !b) return null;
  return a.reduce((sum, v, i) => sum + v * b[i], 0) / a.length;
}

export function alignPages([before, center, after], samples, seed) {
  const ranked = [];
  for (const [page, sample] of samples) {
    const direct = score(center, sample);
    const neighbors = [score(before, samples.get(page - 1)), score(after, samples.get(page + 1))]
      .filter(n => n != null);
    const support = neighbors.filter(n => n >= 0.90).length;
    if (direct == null && !support) continue;
    ranked.push({ page, direct, support, rank: (direct ?? 0) + support * 0.12 });
  }
  ranked.sort((a, b) => b.rank - a.rank);
  const best = ranked[0];
  if (!best) return { page: seed, confident: false };
  // 即便两侧相符，也不能自动穿过缺图或空白页。重复画面交给读者判断。
  // When the complete known sequence matches exactly, a visually similar but
  // different page elsewhere need not force a prompt. Exact duplicates still do.
  const exact = best.direct === 1 && best.support > 0 &&
    (!before || score(before,samples.get(best.page-1)) === 1) &&
    (!after || score(after,samples.get(best.page+1)) === 1) &&
    ranked.slice(1).every(other => (other.direct ?? 0) < 1);
  const confident = exact || (best.direct >= 0.96 && best.support > 0
    && ranked.slice(1).every(other => best.direct - (other.direct ?? 0) > 0.06));
  return { page: best.page, confident };
}

export function pageUrl(api, source, page) {
  const data = page?.base64_data?.trim();
  if (data) return data.startsWith('data:') ? data : 'data:image/jpeg;base64,' + data;
  return page?.url?.trim() ? api.proxyImageUrl(source, page.url.trim(), { pageImage: true }) : '';
}

export async function decodePage(url, signal) {
  if (!url || signal.aborted) throw new Error('图片不可用');
  const image = new Image();
  let timer, abort;
  try {
    await new Promise((resolve, reject) => {
      abort = () => {
        reject(new Error('无法解码此页'));
        image.removeAttribute('src');
      };
      timer = setTimeout(abort, 8000);
      signal.addEventListener('abort', abort, { once: true });
      image.onerror = abort;
      image.onload = () => {
        if (typeof image.decode !== 'function') return abort();
        image.decode().then(resolve, abort);
      };
      image.src = url;
    });
    if (!image.naturalWidth || !image.naturalHeight || signal.aborted) throw new Error('图片不可用');
    return image;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    image.onload = image.onerror = null;
  }
}

async function sample(url, signal, mounted) {
  try {
    const image = mounted?.naturalWidth ? mounted : await decodePage(url, signal);
    return thumbnail(image);
  } catch {
    return null; // 跨域画布不可读时仍可手选。
  }
}

export async function locatePage({ originals, index, urls, seed, signal }) {
  if (!originals.length) return { page: seed, confident: false };
  const reference = await Promise.all([-1, 0, 1].map(offset => {
    const page = index + offset;
    if (!originals[page]) return null;
    const mounted = document.querySelector('#reader-stage img[data-img-page="' + page + '"]');
    if (mounted?.complete && !mounted.naturalWidth) return null;
    return sample(originals[page]?.url, signal, mounted);
  }));
  if (!reference.some(Boolean)) return { page: seed, confident: false };
  return sampleWindow(reference, urls, seed, signal);
}

export async function sampleWindow(reference, urls, seed, signal, transform = value => value) {
  const samples = new Map();
  // 最多同时解码三张；只保留缩略特征。窗口外可在预览中继续翻找。
  for (let first = Math.max(seed - 4, 0); first <= seed + 4 && first < urls.length; first += 3) {
    if (signal.aborted) return null;
    await Promise.all(urls.slice(first, Math.min(first + 3, seed + 5)).map(async (url, offset) => {
      samples.set(first + offset, transform(await sample(url, signal)));
    }));
  }
  return alignPages(reference, samples, seed);
}
