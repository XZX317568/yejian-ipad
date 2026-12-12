/* ==========================================================================
   页间 v8.0 · P0-4 异形宽高比封面防毁容适配（纯原生 · 零依赖）
   Apple Books 式优雅双层展示：
     - 标准漫画比例（w/h ∈ [0.56, 0.80]）：维持 object-fit: cover 满铺，零模糊、零灰边；
     - 明显偏宽（画集）/ 偏窄（竖排书脊）异形封面：容器加 .cover-fit-adaptive，
       底层同图柔和模糊铺满、上层 object-fit: contain 完整呈现——
       书脊竖排标题/卷号文字绝不再被 center-crop 硬裁；
     - 容器外框始终维持 2:3 网格节奏：零布局抖动、零 reflow。
   失败路径（图裂/跨域/尺寸异常）一律静默放弃，封面保持原 cover 行为。
   ========================================================================== */

/** 标准漫画封面宽高比容忍区间（w/h）。
    容器恒为 2:3≈0.667；区间内裁切 ≤ 10% 人眼无感，维持满铺；
    超出（偏宽画集 0.8 / 偏窄书脊 0.57 等）即启用 contain 双层展示 */
export const COVER_RATIO_MIN = 0.60;
export const COVER_RATIO_MAX = 0.74;

/**
 * 对单张封面图执行异形适配决策（幂等）。
 * @param {HTMLImageElement} img .book-cover 内的封面 <img>
 * @returns {boolean} 是否启用了自适应双层展示
 */
export function applyCoverFitAdaptive(img) {
  try {
    if (!img || !(img instanceof HTMLImageElement)) return false;
    const cover = img.closest('.book-cover');
    if (!cover) return false;

    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    if (nw < 8 || nh < 8) return false;

    const ratio = nw / nh;
    if (ratio >= COVER_RATIO_MIN && ratio <= COVER_RATIO_MAX) {
      // 标准漫画比例：绝不降级——若曾被误标，摘除自适应态
      if (cover.classList.contains('cover-fit-adaptive')) {
        cover.classList.remove('cover-fit-adaptive');
        cover.querySelector('.cover-fit-backdrop')?.remove();
        cover.querySelector('.cover-fit-frame')?.remove();
        img.style.visibility = '';
      }
      return false;
    }

    if (cover.classList.contains('cover-fit-adaptive')) return true; // 幂等

    // 1) 底层模糊扩展（同图 cover 铺满容器，补足 contain 的两侧/上下空隙）
    if (!cover.querySelector(':scope > .cover-fit-backdrop')) {
      const backdrop = document.createElement('div');
      backdrop.className = 'cover-fit-backdrop';
      backdrop.setAttribute('aria-hidden', 'true');
      const bg = document.createElement('img');
      bg.src = img.currentSrc || img.src;
      bg.alt = '';
      bg.decoding = 'async';
      backdrop.appendChild(bg);
      cover.insertBefore(backdrop, cover.firstChild);
    }

    // 2) 上层完整主图（contain）：克隆节点包裹进 .cover-fit-frame，
    //    原图隐藏但保留在 DOM——onerror 回退契约与 Hero 飞跃捕获链路零破坏
    if (!cover.querySelector(':scope > .cover-fit-frame')) {
      const frame = document.createElement('div');
      frame.className = 'cover-fit-frame';
      frame.setAttribute('aria-hidden', 'true');
      const fg = img.cloneNode(false);
      fg.removeAttribute('onerror');
      fg.removeAttribute('id');
      fg.alt = '';
      fg.decoding = 'async';
      frame.appendChild(fg);
      cover.insertBefore(frame, img.nextSibling);
      img.style.visibility = 'hidden';
    }

    cover.classList.add('cover-fit-adaptive');
    return true;
  } catch {
    return false;
  }
}

/**
 * 扫描容器内所有 .book-cover img，已加载的立即判定，未加载的挂一次性监听。
 * 与 hydrateCoverAccents 同构的温和水合模式——重复调用幂等，绝不叠加监听。
 * @param {ParentNode} container
 */
export function hydrateCoverFitAdaptive(container) {
  if (!container || !container.querySelectorAll) return;
  container.querySelectorAll('.book-cover img').forEach((img) => {
    if (!(img instanceof HTMLImageElement)) return;
    if (img.dataset.coverFitBound === '1') return;
    img.dataset.coverFitBound = '1';
    const apply = () => {
      try {
        applyCoverFitAdaptive(img);
      } catch {
        // 单张失败绝不影响其余封面
      }
    };
    if (img.complete && (img.naturalWidth || 0) >= 8) {
      apply();
    } else {
      img.addEventListener('load', apply, { once: true });
    }
  });
}
