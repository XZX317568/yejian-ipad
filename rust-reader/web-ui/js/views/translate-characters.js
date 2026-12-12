/* ==========================================================================
   页间 v6 · 作品角色人设记忆抽屉（Character Persona Memory）
   - 维护整部漫画的角色译名、别名、第一人称自称、口吻风格与人物关系
   - 支持一键采纳 AI 翻译过程中自动识别出的新角色
   - 锁定人设后会参与缓存键哈希，驱动后续页严格遵循角色语气与称谓
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import { openModal, showToast, esc } from '../state.js';
import { haptic } from '../motion.js';

function normalizeCharacterList(res) {
  const raw = Array.isArray(res)
    ? res
    : (Array.isArray(res?.characters) ? res.characters : []);
  return raw.map((c) => ({
    name: String(c?.name || ''),
    aliases: Array.isArray(c?.aliases)
      ? c.aliases.map((a) => String(a || '').trim()).filter(Boolean)
      : parseAliasesInput(c?.aliases),
    first_person: String(c?.first_person || ''),
    speech_style: String(c?.speech_style || ''),
    relations: String(c?.relations || ''),
    locked: Boolean(c?.locked),
  }));
}

function parseAliasesInput(raw) {
  if (Array.isArray(raw)) {
    return raw.map((a) => String(a || '').trim()).filter(Boolean);
  }
  return String(raw || '')
    .split(/[,，、/;|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 打开「角色人设记忆」抽屉（详情页与阅读器翻译面板共用）。
 */
export async function openCharactersDrawer(
  workId,
  workTitle = '',
  { suggestedCharacters = [], onChanged = null } = {},
) {
  const safeWorkId = String(workId || 'default');
  let characters = [];
  try {
    const res = await api.getCharacters(safeWorkId);
    characters = normalizeCharacterList(res);
  } catch {
    characters = [];
  }

  const renderBody = (panel, close) => {
    const body = panel.querySelector('.modal-body');
    if (!body) return;

    const lockedNames = new Set(
      characters
        .filter((c) => c.locked)
        .map((c) => c.name.trim().toLowerCase())
        .filter(Boolean),
    );
    const seenSuggested = new Set();
    const pendingSuggestions = (suggestedCharacters || []).filter((s) => {
      const n = String(s?.name || '').trim().toLowerCase();
      if (!n || lockedNames.has(n) || seenSuggested.has(n)) return false;
      seenSuggested.add(n);
      return true;
    });

    body.innerHTML = `
      <p class="text-muted" style="margin:0 0 12px;font-size:13px;">
        作品 <strong>${esc(workTitle || safeWorkId)}</strong> 的角色人设与口吻记忆库。开启「锁定」后，大模型翻译后续页时会严格保持该角色的第一人称自称、口癖与称谓关系。
      </p>

      ${pendingSuggestions.length ? `
        <div style="margin-bottom:14px;padding:12px;border-radius:var(--r-md);background:var(--bg-secondary);">
          <div style="font-size:12px;font-weight:700;margin-bottom:8px;color:var(--ink-2);">AI 本页发现的新角色（点击采纳并锁定）</div>
          <div class="chip-row">
            ${pendingSuggestions.map((s, idx) => `
              <button type="button" class="chip" data-adopt-char="${idx}">
                <span>${esc(s.name)}${s.first_person ? ` · 自称「${esc(s.first_person)}」` : ''}${s.speech_style ? ` · ${esc(s.speech_style)}` : ''}</span>
                ${iconHtml('plus', 'icon-sm')}
              </button>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <div style="padding:12px;border-radius:var(--r-md);background:var(--bg-secondary);margin-bottom:14px;">
        <div style="font-size:12px;font-weight:700;margin-bottom:8px;color:var(--ink-2);">新增角色人设</div>
        <div class="form-grid-2" style="margin-bottom:8px;">
          <input id="ch-new-name" class="input" type="text" placeholder="角色译名（如 炭治郎 / 路飞）" />
          <input id="ch-new-aliases" class="input" type="text" placeholder="原名/别名（逗号分隔，如 竈門炭治郎, たんじろう）" />
        </div>
        <div class="form-grid-2" style="margin-bottom:8px;">
          <input id="ch-new-fp" class="input" type="text" placeholder="第一人称自称（如 我 / 俺 / 老子 / 在下）" />
          <input id="ch-new-style" class="input" type="text" placeholder="口吻风格（如 温和有礼 / 热血粗犷 / 高冷敬语）" />
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <input id="ch-new-rel" class="input" type="text" style="flex:1 1 200px;" placeholder="称谓与关系（如 称祢豆子为妹妹，对师父用敬语）" />
          <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;white-space:nowrap;">
            <input id="ch-new-locked" type="checkbox" checked /> 锁定
          </label>
          <button type="button" class="btn btn-primary btn-sm" id="ch-add-btn">
            ${iconHtml('plus', 'icon-sm')}<span>添加</span>
          </button>
        </div>
      </div>

      <div id="ch-list">
        ${characters.length === 0 ? `
          <div class="empty-state" style="padding:28px 12px;">
            <p class="empty-desc" style="margin:0;">暂无角色人设。翻译过程中 AI 也会自动归纳新角色，或在此手动登记主角口吻。</p>
          </div>
        ` : characters.map((ch, idx) => `
          <div class="character-card" data-ch-idx="${idx}">
            <div class="character-card-head">
              <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">
                <input class="input" data-ch-field="name" value="${esc(ch.name)}" placeholder="角色名" style="min-height:36px;padding:6px 10px;font-weight:700;max-width:180px;" />
                <span style="font-size:11px;font-weight:600;color:${ch.locked ? 'var(--accent-text)' : 'var(--ink-3)'};white-space:nowrap;">
                  ${ch.locked ? '已锁定 · 强制一致' : '未锁定 · 供参考'}
                </span>
              </div>
              <div style="display:flex;gap:4px;align-items:center;">
                <button type="button" class="icon-btn" data-ch-toggle-lock="${idx}" title="${ch.locked ? '取消锁定' : '锁定人设'}">
                  ${iconHtml(ch.locked ? 'lock' : 'unlock', 'icon-sm')}
                </button>
                <button type="button" class="icon-btn" data-ch-del="${idx}" title="删除角色" style="color:var(--red);">
                  ${iconHtml('trash', 'icon-sm')}
                </button>
              </div>
            </div>
            <div class="form-grid-2" style="margin-top:8px;">
              <input class="input" data-ch-field="aliases" value="${esc((ch.aliases || []).join(', '))}" placeholder="原名/别名（逗号分隔）" style="min-height:34px;padding:5px 10px;font-size:12px;" />
              <input class="input" data-ch-field="first_person" value="${esc(ch.first_person)}" placeholder="自称（我 / 俺 / 在下）" style="min-height:34px;padding:5px 10px;font-size:12px;" />
            </div>
            <div class="form-grid-2" style="margin-top:6px;">
              <input class="input" data-ch-field="speech_style" value="${esc(ch.speech_style)}" placeholder="口吻风格" style="min-height:34px;padding:5px 10px;font-size:12px;" />
              <input class="input" data-ch-field="relations" value="${esc(ch.relations)}" placeholder="称谓与人物关系" style="min-height:34px;padding:5px 10px;font-size:12px;" />
            </div>
          </div>
        `).join('')}
      </div>
    `;

    body.querySelectorAll('[data-adopt-char]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = pendingSuggestions[Number(btn.dataset.adoptChar)];
        if (!s) return;
        const name = String(s.name || '').trim();
        const key = name.toLowerCase();
        const suggestedAliases = parseAliasesInput(s.aliases);
        const existingIdx = characters.findIndex(
          (c) => c.name.trim().toLowerCase() === key,
        );
        if (existingIdx >= 0) {
          const prev = characters[existingIdx];
          const mergedAliases = [...new Set([...(prev.aliases || []), ...suggestedAliases])];
          const upgraded = {
            name: prev.name.trim() || name,
            aliases: mergedAliases,
            first_person: prev.first_person.trim() || String(s.first_person || '').trim(),
            speech_style: prev.speech_style.trim() || String(s.speech_style || '').trim(),
            relations: prev.relations.trim() || String(s.relations || '').trim(),
            locked: true,
          };
          characters.splice(existingIdx, 1);
          characters.unshift(upgraded);
        } else {
          characters.unshift({
            name,
            aliases: suggestedAliases,
            first_person: String(s.first_person || '').trim(),
            speech_style: String(s.speech_style || '').trim(),
            relations: String(s.relations || '').trim(),
            locked: true,
          });
        }
        haptic('light');
        renderBody(panel, close);
      });
    });

    body.querySelector('#ch-add-btn')?.addEventListener('click', () => {
      const name = body.querySelector('#ch-new-name').value.trim();
      const aliases = parseAliasesInput(body.querySelector('#ch-new-aliases').value);
      const first_person = body.querySelector('#ch-new-fp').value.trim();
      const speech_style = body.querySelector('#ch-new-style').value.trim();
      const relations = body.querySelector('#ch-new-rel').value.trim();
      const locked = body.querySelector('#ch-new-locked').checked;
      if (!name) {
        showToast('请填写角色译名', 'error');
        return;
      }
      const existingIdx = characters.findIndex(
        (c) => c.name.trim().toLowerCase() === name.toLowerCase(),
      );
      const item = { name, aliases, first_person, speech_style, relations, locked };
      if (existingIdx >= 0) {
        characters[existingIdx] = item;
      } else {
        characters.unshift(item);
      }
      haptic('light');
      renderBody(panel, close);
    });

    body.querySelectorAll('.character-card').forEach((card) => {
      const idx = Number(card.dataset.chIdx);
      card.querySelectorAll('[data-ch-field]').forEach((input) => {
        input.addEventListener('input', () => {
          if (!characters[idx]) return;
          const field = input.dataset.chField;
          if (field === 'aliases') {
            characters[idx].aliases = parseAliasesInput(input.value);
          } else {
            characters[idx][field] = input.value;
          }
        });
      });
    });

    body.querySelectorAll('[data-ch-toggle-lock]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.chToggleLock);
        if (!characters[idx]) return;
        characters[idx].locked = !characters[idx].locked;
        renderBody(panel, close);
      });
    });

    body.querySelectorAll('[data-ch-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.chDel);
        characters.splice(idx, 1);
        renderBody(panel, close);
      });
    });
  };

  openModal({
    title: '角色人设记忆（Characters）',
    sheet: true,
    wide: true,
    bodyHtml: '<div class="empty-state"><div class="spinner"></div></div>',
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="ch-save-btn">保存角色人设</button>
    `,
    onMount: (panel, close) => {
      renderBody(panel, close);
      panel.querySelector('#ch-save-btn')?.addEventListener('click', async () => {
        const cleaned = characters
          .map((c) => ({
            name: String(c.name || '').trim(),
            aliases: parseAliasesInput(c.aliases),
            first_person: String(c.first_person || '').trim(),
            speech_style: String(c.speech_style || '').trim(),
            relations: String(c.relations || '').trim(),
            locked: Boolean(c.locked),
          }))
          .filter((c) => c.name);
        await api.putCharacters(safeWorkId, cleaned);
        haptic('success');
        showToast(`已保存 ${cleaned.length} 位角色人设`, 'success');
        close();
        if (onChanged) onChanged(cleaned);
      });
    },
  });
}
