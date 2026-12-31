/* ==========================================================================
   页间 v6.6 · 私密书房（Private Vault · Panels / TachiyomiSY 风格）
   - 私密清单按本机书库保存；仅升级时读取同一 Origin 的旧记录
   - 4 位数字 PIN 码：优先 Web Crypto SHA-256 加盐哈希，降级轻量同步哈希，绝不明文存储
   - 会话解锁态仅存于内存（刷新页面或点击「立即上锁」立刻重新锁定隐藏）
   - Apple 风格毛玻璃 PIN 码设置 / 解锁 / 修改弹窗（支持触控数字键盘与物理键盘输入）
   ========================================================================== */

import { bridge } from '../bridge.js';
import { api } from '../api.js';
import { iconHtml } from '../icons.js';
import { openModal, showToast, esc } from '../state.js';
import { haptic } from '../motion.js';

const VAULT_IDS_KEY = 'yejian_vault_ids_v1';
const VAULT_PIN_HASH_KEY = 'yejian_vault_pin_hash_v1';
const PIN_LENGTH = 4;
const PIN_SALT = 'yejian-private-vault-v1:';

// 会话级内存态：刷新页面自动重置为锁定
let vaultUnlocked = false;
let vaultViewActive = false;

let shelf;
let sessionProof = null;
let writing = null;
let unavailable = false;

function acceptShelf(data) {
  if (!Number.isSafeInteger(data?.revision) || !Array.isArray(data.ids)
    || !data.ids.every(id => typeof id === 'string' && id.trim())
    || typeof data.review_required !== 'boolean' || ![null,'fb64','sha256'].includes(data.lock)) {
    throw new Error('私密书房清单不可用');
  }
  shelf = { ...data, ids: new Set(data.ids) };
}

export async function initializeVault() {
  const current = await api.privateShelf({action:'load'});
  if (current?.review_required && current.revision === 0) {
    const ids = Array.from(readStoredIds(true));
    const verifier = window.localStorage.getItem(VAULT_PIN_HASH_KEY) || null;
    if (ids.length || verifier) {
      acceptShelf(await api.privateShelf({action:'adopt',ids,verifier}));
      return;
    }
  }
  acceptShelf(current);
}

export const vaultNeedsReview = () => Boolean(shelf?.review_required);

export async function confirmVaultReview() {
  if (writing || unavailable || !shelf?.review_required) throw new Error('请重新核对私密书房');
  acceptShelf(await api.privateShelf({action:'confirm',revision:shelf.revision}));
}

function readStoredIds(strict = false, localRead = false) {
  if (shelf) {
    if (strict && (writing || unavailable || (!localRead && shelf.review_required))) throw new Error('请先核对私密书房');
    return new Set(shelf.ids);
  }
  try {
    const raw = window.localStorage.getItem(VAULT_IDS_KEY);
    if (raw == null) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || (strict && !parsed.every(id =>
      (typeof id === 'string' && id.trim()) || Number.isSafeInteger(id)))) {
      throw new Error('私密书房清单异常');
    }
    return new Set(parsed.map((x) => String(x)).filter(Boolean));
  } catch {
    if (strict) throw new Error('私密书房清单不可用');
    return new Set();
  }
}

function writeStoredIds(ids) {
  if (!shelf || writing || unavailable) return false;
  const prior = shelf.ids;
  // Hide additions immediately; never reveal removals before the write succeeds.
  shelf.ids = new Set([...prior, ...ids]);
  writing = api.privateShelf({action:'edit', ids:[...ids], revision:shelf.revision, previous:sessionProof})
    .then(data => { acceptShelf(data); return true; })
    .catch(() => {
      unavailable = true;
      showToast('私密清单未能确认。请重新打开应用核对，暂不能导出。', 'error');
      return false;
    })
    .finally(() => { writing = null; });
  return true;
}

export async function vaultSaved() {
  if (writing) return writing;
  return Boolean(shelf && !unavailable);
}

async function writeStoredPinHash(verifier, previous) {
  if (!shelf || writing || unavailable) throw new Error('未能更新私密书房');
  acceptShelf(await api.privateShelf({action:'set_lock', verifier, previous, revision:shelf.revision}));
  sessionProof = verifier;
}

/**
 * 轻量同步降级哈希（双 32 位混合，仅在非安全上下文 crypto.subtle 不可用时启用）
 */
function fallbackHashPin(pin) {
  const input = `${PIN_SALT}${pin}:fb`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i + 1) * 31);
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 = (h2 << 13) | (h2 >>> 19);
  }
  h1 ^= h2 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h2 ^= h1 >>> 13;
  h2 = Math.imul(h2, 0xc2b2ae35);
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `fb64:${hex1}${hex2}`;
}

async function sha256HashPin(pin) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof TextEncoder === 'undefined') {
    return null;
  }
  try {
    const bytes = new TextEncoder().encode(`${PIN_SALT}${pin}`);
    const digest = await subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return `sha256:${hex}`;
  } catch {
    return null;
  }
}

async function hashPin(pin) {
  const sha = await sha256HashPin(pin);
  if (sha) return sha;
  return fallbackHashPin(pin);
}

async function verifyPin(pin) {
  if (!shelf?.lock || unavailable) return null;
  const verifier = shelf.lock === 'sha256' ? await sha256HashPin(pin) : fallbackHashPin(pin);
  if (!verifier) return null;
  const result = await api.privateShelf({action:'check', verifier});
  return result?.verified === true ? verifier : null;
}

export function getVaultBookIds(options) {
  return readStoredIds(options?.strict === true, options?.localRead === true);
}

export function isBookInVault(bookId) {
  if (!bookId) return false;
  return readStoredIds().has(String(bookId));
}

export function getVaultCount() {
  return readStoredIds().size;
}

export function hasVaultPin() {
  return Boolean(shelf?.lock);
}

export function isVaultUnlocked() {
  return vaultUnlocked;
}

export function isVaultViewActive() {
  return vaultUnlocked && vaultViewActive;
}

export function setVaultViewActive(active) {
  vaultViewActive = Boolean(active) && vaultUnlocked;
}

export function lockVault() {
  sessionProof = null;
  vaultUnlocked = false;
  vaultViewActive = false;
}

export function addBooksToVault(ids) {
  const set = readStoredIds();
  let added = 0;
  for (const rawId of ids || []) {
    const id = String(rawId || '');
    if (!id) continue;
    if (!set.has(id)) {
      set.add(id);
      added += 1;
    }
  }
  if (added > 0 && !writeStoredIds(set)) return 0;
  return added;
}

export function removeBooksFromVault(ids) {
  const set = readStoredIds();
  let removed = 0;
  for (const rawId of ids || []) {
    const id = String(rawId || '');
    if (!id) continue;
    if (set.delete(id)) {
      removed += 1;
    }
  }
  if (removed > 0 && !writeStoredIds(set)) return 0;
  return removed;
}

export function toggleBookInVault(bookId) {
  const id = String(bookId || '');
  if (!id) return false;
  const set = readStoredIds();
  if (set.has(id)) {
    set.delete(id);
    writeStoredIds(set);
    return false;
  }
  set.add(id);
  writeStoredIds(set);
  return true;
}

/**
 * Apple 风格毛玻璃 4 位 PIN 码弹窗
 * @param {{ mode?: 'unlock'|'setup'|'change', onSuccess?: () => void }} opts
 */
export function openVaultPinModal({ mode = 'unlock', onSuccess } = {}) {
  const resolvedMode = (mode === 'unlock' && !hasVaultPin()) ? 'setup' : mode;

  // 状态机阶段：verify-old -> enter-new -> confirm-new | unlock
  let step = resolvedMode === 'change'
    ? 'verify-old'
    : (resolvedMode === 'setup' ? 'enter-new' : 'unlock');
  let buffer = '';
  let firstNewPin = '';
  let previousProof = null;
  let busy = false;

  const modalTitle = resolvedMode === 'setup'
    ? '设置私密书房 PIN'
    : (resolvedMode === 'change' ? '修改私密书房 PIN' : '解锁私密书房');

  function getStepCopy() {
    if (step === 'verify-old') {
      return {
        heading: '验证当前 PIN 码',
        sub: '请输入当前 4 位数字密码以继续修改。',
      };
    }
    if (step === 'enter-new') {
      return {
        heading: resolvedMode === 'change' ? '输入新 PIN 码' : '创建 4 位数字 PIN',
        sub: 'PIN 码仅在本地加密校验，刷新页面后自动重新上锁。',
      };
    }
    if (step === 'confirm-new') {
      return {
        heading: '再次输入以确认',
        sub: '请重复刚刚输入的 4 位数字密码。',
      };
    }
    return {
      heading: '输入 4 位 PIN 码',
      sub: '验证通过后将显示隐藏的私密藏书。',
    };
  }

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'back'];

  openModal({
    title: modalTitle,
    sheet: false,
    bodyHtml: `
      <div class="vault-pin-modal" id="vault-pin-root">
        <div class="vault-pin-header">
          <div class="vault-pin-icon" aria-hidden="true">${iconHtml('lock')}</div>
          <div class="vault-pin-heading" id="vault-pin-heading"></div>
          <p class="vault-pin-sub" id="vault-pin-sub"></p>
        </div>

        <div class="vault-pin-dots" id="vault-pin-dots" role="status" aria-live="polite" aria-label="已输入 0 位密码">
          ${Array.from({ length: PIN_LENGTH }, (_, idx) => `<span class="vault-pin-dot" data-dot-index="${idx}"></span>`).join('')}
        </div>

        <div class="vault-pin-error" id="vault-pin-error" role="alert" aria-live="assertive"></div>

        <div class="vault-pin-pad" role="group" aria-label="数字键盘">
          ${keys.map((k) => {
            if (k === 'clear') {
              return `<button type="button" class="vault-pin-key is-util" data-pin-key="clear" aria-label="清空">清空</button>`;
            }
            if (k === 'back') {
              return `<button type="button" class="vault-pin-key is-util" data-pin-key="back" aria-label="退格">退格</button>`;
            }
            return `<button type="button" class="vault-pin-key" data-pin-key="${k}" aria-label="数字 ${k}">${k}</button>`;
          }).join('')}
        </div>
      </div>
    `,
    onMount: (panel, close) => {
      const root = panel.querySelector('#vault-pin-root');
      const headingEl = panel.querySelector('#vault-pin-heading');
      const subEl = panel.querySelector('#vault-pin-sub');
      const dotsWrap = panel.querySelector('#vault-pin-dots');
      const dots = Array.from(panel.querySelectorAll('.vault-pin-dot'));
      const errorEl = panel.querySelector('#vault-pin-error');

      function renderState(errorMsg = '') {
        const copy = getStepCopy();
        if (headingEl) headingEl.textContent = copy.heading;
        if (subEl) subEl.textContent = copy.sub;
        dots.forEach((dot, idx) => {
          dot.classList.toggle('is-filled', idx < buffer.length);
        });
        if (dotsWrap) {
          dotsWrap.setAttribute('aria-label', `已输入 ${buffer.length} 位，共 ${PIN_LENGTH} 位`);
        }
        if (errorEl) {
          errorEl.textContent = errorMsg;
        }
      }

      function triggerError(msg) {
        buffer = '';
        renderState(msg);
        haptic('light');
        if (dotsWrap) {
          dotsWrap.classList.remove('is-shake');
          void dotsWrap.offsetWidth;
          dotsWrap.classList.add('is-shake');
        }
      }

      async function handleCompletePin(pin) {
        busy = true;
        try {
          if (step === 'unlock') {
            const ok = await verifyPin(pin);
            if (!ok) {
              triggerError('PIN 码不正确，请重试');
              return;
            }
            sessionProof = ok;
            vaultUnlocked = true;
            vaultViewActive = true;
            haptic('light');
            cleanupAndClose();
            showToast('私密书房已解锁', 'success');
            if (typeof onSuccess === 'function') onSuccess();
            return;
          }

          if (step === 'verify-old') {
            const ok = await verifyPin(pin);
            if (!ok) {
              triggerError('当前 PIN 码不正确');
              return;
            }
            previousProof = ok;
            step = 'enter-new';
            buffer = '';
            renderState('');
            return;
          }

          if (step === 'enter-new') {
            firstNewPin = pin;
            step = 'confirm-new';
            buffer = '';
            renderState('');
            return;
          }

          if (step === 'confirm-new') {
            if (pin !== firstNewPin) {
              firstNewPin = '';
              step = 'enter-new';
              triggerError('两次输入不一致，请重新设置');
              return;
            }
            const hashed = await hashPin(pin);
            await writeStoredPinHash(hashed, previousProof);
            previousProof = null;
            vaultUnlocked = true;
            if (resolvedMode === 'setup') {
              vaultViewActive = true;
            }
            haptic('light');
            cleanupAndClose();
            showToast(resolvedMode === 'change' ? 'PIN 码已更新' : '私密书房 PIN 已设置', 'success');
            if (typeof onSuccess === 'function') onSuccess();
          }
        } catch {
          triggerError('未能核对私密书房，请重新打开应用后再试');
        } finally {
          busy = false;
        }
      }

      function pushDigit(digit) {
        if (busy || buffer.length >= PIN_LENGTH) return;
        buffer += digit;
        renderState('');
        haptic('light');
        if (buffer.length === PIN_LENGTH) {
          const pin = buffer;
          setTimeout(() => {
            handleCompletePin(pin);
          }, 90);
        }
      }

      function handleKeyInput(key) {
        if (busy) return;
        if (key === 'clear') {
          buffer = '';
          renderState('');
          return;
        }
        if (key === 'back') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            renderState('');
          }
          return;
        }
        if (/^[0-9]$/.test(key)) {
          pushDigit(key);
        }
      }

      const onKeyDown = (e) => {
        if (!document.body.contains(root)) {
          window.removeEventListener('keydown', onKeyDown);
          return;
        }
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key >= '0' && e.key <= '9') {
          e.preventDefault();
          handleKeyInput(e.key);
        } else if (e.key === 'Backspace') {
          e.preventDefault();
          handleKeyInput('back');
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cleanupAndClose();
        }
      };

      function cleanupAndClose() {
        window.removeEventListener('keydown', onKeyDown);
        close();
      }

      root?.addEventListener('click', (e) => {
        const keyBtn = e.target.closest('[data-pin-key]');
        if (!keyBtn) return;
        handleKeyInput(keyBtn.getAttribute('data-pin-key'));
      });

      // 当用户通过遮罩或右上角按钮关闭弹窗时，利用 MutationObserver 清理监听
      const observer = new MutationObserver(() => {
        if (!document.body.contains(root)) {
          window.removeEventListener('keydown', onKeyDown);
          observer.disconnect();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });

      window.addEventListener('keydown', onKeyDown);
      renderState('');
    },
  });
}

/**
 * 作品卡片快捷操作菜单（支持一键移入/移出私密书房）
 */
export function openBookQuickMenuModal(book, { inVault, onToggleVault, onToggleFavorite, onRead, onDetail } = {}) {
  if (!book) return;
  const vaultLabel = inVault ? '移出私密书房' : '移入私密书房';
  const vaultDesc = inVault
    ? '恢复在主书库与继续阅读中正常显示'
    : '隐藏此作品，仅在输入 PIN 解锁私密书房后可见';
  const isFav = Boolean(book.favorite);
  const favLabel = isFav ? '取消收藏' : '收藏';
  const favDesc = isFav ? '从收藏中移除，仍保留在书库' : '标记为心头好，随时快速找到';

  openModal({
    title: book.title || '作品操作',
    sheet: true,
    bodyHtml: `
      <div class="vault-book-menu" id="vault-book-menu">
        <button type="button" class="vault-menu-item" data-menu-act="read">
          <span class="vault-menu-icon">${iconHtml('book-open', 'icon-sm')}</span>
          <span class="vault-menu-copy">
            <span class="vault-menu-title">立即阅读</span>
            <span class="vault-menu-desc">从上次阅读进度继续</span>
          </span>
        </button>
        <button type="button" class="vault-menu-item" data-menu-act="favorite">
          <span class="vault-menu-icon ${isFav ? 'is-fav' : ''}">${iconHtml(isFav ? 'heart-fill' : 'heart', 'icon-sm')}</span>
          <span class="vault-menu-copy">
            <span class="vault-menu-title">${esc(favLabel)}</span>
            <span class="vault-menu-desc">${esc(favDesc)}</span>
          </span>
        </button>
        <button type="button" class="vault-menu-item" data-menu-act="detail">
          <span class="vault-menu-icon">${iconHtml('info', 'icon-sm')}</span>
          <span class="vault-menu-copy">
            <span class="vault-menu-title">作品详情</span>
            <span class="vault-menu-desc">查看章节列表、分类与元数据</span>
          </span>
        </button>
        <button type="button" class="vault-menu-item ${inVault ? 'is-unlock' : 'is-lock'}" data-menu-act="toggle-vault">
          <span class="vault-menu-icon">${iconHtml(inVault ? 'unlock' : 'lock', 'icon-sm')}</span>
          <span class="vault-menu-copy">
            <span class="vault-menu-title">${esc(vaultLabel)}</span>
            <span class="vault-menu-desc">${esc(vaultDesc)}</span>
          </span>
        </button>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
    `,
    onMount: (panel, close) => {
      panel.querySelector('#vault-book-menu')?.addEventListener('click', (e) => {
        const item = e.target.closest('[data-menu-act]');
        if (!item) return;
        const act = item.getAttribute('data-menu-act');
        if (act === 'favorite' && typeof onToggleFavorite === 'function') {
          close();
          onToggleFavorite(book, item);
          return;
        }
        close();
        if (act === 'read' && typeof onRead === 'function') {
          onRead(book);
        } else if (act === 'detail' && typeof onDetail === 'function') {
          onDetail(book);
        } else if (act === 'toggle-vault' && typeof onToggleVault === 'function') {
          onToggleVault(book);
        }
      });
    },
  });
}
