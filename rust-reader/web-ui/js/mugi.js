// Milk Frog (奶蛙) official mascot for Sumi — authentic deadpan stare, sudden convulsive laugh,
// and instant "battle-face" snapback. Distinct Day & Night choreographies.
// Exported names mugiMark / playMugiIntro are kept stable for existing callers.

const STORAGE_KEY = 'yejian.iconCover';
const YELLOW = '#FFCA41';
const YELLOW_NIGHT = '#C99B34';
const BELLY_DAY = '#FFF0BE';
const BELLY_NIGHT = '#E5C77A';
const WHITE = '#FFFDF3';
const INK = '#29243A';
const PINK = '#FF968C';
const LEMON = '#FFDB79';

const p = (d, c) => `<path fill="${c}" d="${d}"/>`;
const line = (d, c, w) => `<path fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" d="${d}"/>`;
const dot = (x, y, r, c) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${c}"/>`;
const oval = (x, y, rx, ry, deg, c) => `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" transform="rotate(${deg} ${x} ${y})" fill="${c}"/>`;
const rect = (x, y, w, h, c, r = 0) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${c}"/>`;
const star = (x, y, r, c) => `<g transform="translate(${x} ${y}) scale(${r / 10})">${p('M0 -10Q1 -1 9 0Q1 1 0 10Q-1 1 -9 0Q-1 -1 0 -10Z', c)}</g>`;
const motifEyes = (y, c = INK) => dot(122, y, 4, c) + dot(150, y, 4, c);

export const COVER_TITLES = {
  Cosmos: '小宇宙',
  Bunny: '小兔子',
  Whale: '蓝鲸',
  Daisy: '雏菊',
  Moon: '月夜',
  Cat: '黑猫',
  Berry: '草莓',
  Peak: '雪山',
  Pudding: '布丁',
  Ghost: '幽灵',
  Egg: '荷包蛋',
  Letter: '情书',
};

const BOOK_COVERS = {
  Cosmos: ['#F76051', '#D53B33', `<g transform="translate(136 172) rotate(-17)">${dot(0, 0, 22, LEMON)}${p('M-20 -9C-53 -4 -49 12 0 11S52 -6 21 -9L22 -5C44 -1 28 3 0 3S-44 -1 -22 -5Z', WHITE)}</g>${star(165, 142, 10, WHITE)}${dot(105, 143, 3.8, WHITE)}${dot(151, 203, 2.7, WHITE)}`],
  Bunny: ['#F47B84', '#D54C56', p('M96 220Q95 195 109 182C90 144 107 125 127 171Q134 169 142 171C153 126 173 137 161 182Q178 195 176 220Z', WHITE) + motifEyes(198) + line('M133 204L139 210M133 210L139 204', INK, 2.7)],
  Whale: ['#4387E3', '#2754AB', p('M96 161C112 156 119 165 119 173C137 145 170 157 172 179C172 199 148 206 127 198Q110 190 110 176Q97 174 96 161Z', '#C0ECFF') + p('M117 175Q117 156 130 157Q132 172 117 175M117 185Q141 199 172 179C172 204 135 210 117 185', WHITE) + dot(157, 173, 3.4, INK) + line('M141 150Q140 143 135 141M148 149Q149 141 156 139', WHITE, 4) + dot(103, 147, 3.3, '#B9E7FF')],
  Daisy: ['#389879', '#176E5A', Array.from({ length: 8 }, (_, i) => `<g transform="rotate(${45 * i} 136 173)">${oval(136, 152, 9.5, 15, 0, WHITE)}</g>`).join('') + dot(136, 173, 14, YELLOW)],
  Moon: ['#383B79', '#252551', dot(133, 172, 31, LEMON) + dot(147, 161, 28, '#383B79') + star(154, 155, 13, WHITE) + star(109, 141, 6, WHITE) + dot(165, 174, 3.3, WHITE) + dot(100, 187, 3.3, WHITE)],
  Cat: ['#96DBCD', '#429F99', p('M100 220L100 154Q100 145 106 149L121 159Q135 154 149 159L163 149Q169 145 169 153L172 220Z', '#23243B') + motifEyes(182, '#F9DF7A') + p('M131 190H141L136 195Z', PINK) + line('M104 190L114 193M104 200L114 198M157 192L165 190M157 198L165 200', WHITE, 2.4)],
  Berry: ['#FFC5D0', '#E87E99', p('M135 206C92 176 99 148 134 151C172 148 176 174 145 203Q140 208 135 206Z', '#E8394D') + p('M110 144Q125 142 131 150Q129 142 135 135Q143 139 143 149Q151 141 163 145Q160 154 147 156L156 163Q144 165 137 158Q132 166 120 166L125 157Q115 157 110 144Z', '#27835C') + [119, 132, 147, 156, 127, 142, 138].map((x, i) => oval(x, [173, 171, 170, 178, 185, 183, 196][i], 2.1, 3.1, 0, WHITE)).join('')],
  Peak: ['#78CBE5', '#3496BD', dot(157, 152, 13, '#FFF09C') + p('M86 205L129 147Q132 143 135 147L183 208L170 220H86Z', '#3157A0') + p('M110 173L129 147Q132 143 135 147L157 175L142 170L136 177L126 170L120 175Z', WHITE) + p('M86 181Q123 201 164 205L168 220H86Z', '#1F4079') + p('M86 209Q137 201 171 181L176 216L169 220H86Z', '#337C86') + line('M97 151H111', WHITE, 4)],
  Pudding: ['#AD6849', '#784233', oval(136, 196, 34, 7, 0, WHITE) + p('M111 190L117 161Q136 150 156 161L162 190Q138 202 111 190Z', '#FFDB80') + p('M114 173L117 161Q135 149 156 161L158 170C154 176 148 165 145 176Q143 187 137 177C135 169 124 176 114 173Z', '#8C3D26') + p('M124 157Q118 154 124 150Q122 144 134 142C154 149 157 163 124 157Z', WHITE) + dot(143, 144, 7.5, '#FF6157')],
  Ghost: ['#9877D6', '#64439F', p('M105 199V169A30 30 0 0 1 165 169V197Q165 205 158 202L149 196L140 203Q136 207 132 203L123 196L112 203Q105 206 105 199Z', WHITE) + oval(125, 165, 4, 6, 0, INK) + oval(145, 165, 4, 6, 0, INK) + oval(135, 179, 4, 5, 0, INK) + star(100, 145, 8, LEMON) + star(169, 143, 6, LEMON)],
  Egg: ['#F68B39', '#CD572C', p('M100 170C103 157 114 161 119 149C124 135 148 139 152 150C156 161 172 156 172 175C172 187 158 187 153 198C148 210 129 208 121 199C111 190 93 191 100 170Z', WHITE) + dot(136, 173, 17, '#FFA811') + oval(130, 165, 5, 3, -35, '#FFDC69')],
  Letter: ['#496F9D', '#2C4E7C', rect(101, 151, 69, 48, '#FFE7C3', 5) + p('M102 197L136 169L169 197Q169 199 165 199H106Q103 199 102 197Z', '#FFF2D9') + p('M101 155Q101 151 106 151H165Q170 151 170 155L139 179Q136 182 133 179Z', WHITE) + p('M136 170C125 160 114 174 136 188C158 174 146 160 136 170Z', '#FA5263') + star(111, 139, 6, LEMON) + star(155, 140, 8, LEMON)],
};

const VALID_POSES = [
  'reading', 'laughing', 'serious', 'fainted',
  'sleeping', 'searching', 'waiting', 'celebrating', 'peeking', 'sipping', 'welcoming',
];

export function isNightFrogMode() {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  if (el?.dataset?.nightOverride === '1' || el?.dataset?.theme === 'oled_black') return true;
  if (el?.dataset?.theme) return false;
  return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
}

export function currentCoverId() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && BOOK_COVERS[saved]) return saved;
  } catch { /* ignore */ }
  return 'Cosmos';
}

export function currentCoverTitle(coverId = currentCoverId()) {
  return COVER_TITLES[coverId] || COVER_TITLES.Cosmos;
}

export function coverAccentColor(coverId = currentCoverId()) {
  const entry = BOOK_COVERS[coverId] || BOOK_COVERS.Cosmos;
  return entry[0] || '#F76051';
}

function bodyAndHandsSvg(dark, pose) {
  const skin = dark ? YELLOW_NIGHT : YELLOW;
  const belly = dark ? BELLY_NIGHT : BELLY_DAY;
  const body = p('M52 125C29 148 31 178 59 195Q128 211 192 196C222 189 225 146 198 118L177 111L75 116Z', skin)
    + p('M78 177C78 141 96 118 128 118C161 118 178 143 178 178L168 190Q128 204 88 190Z', belly);
  // During convulsive laughing, arms clutch higher up against the belly/book.
  const arm = p('M55 140Q28 150 35 186Q39 207 67 209C94 211 98 181 74 179L60 178Q52 164 55 140Z', skin);
  const handsTransform = pose === 'laughing' ? 'translate(0 -5)' : '';
  const hands = `<g transform="${handsTransform}">${arm}<g transform="translate(256 -10) scale(-1 1)">${arm}</g></g>`;
  return { body, hands };
}

function bookSvg(coverId, pose = 'reading') {
  const [c, sp, motif] = BOOK_COVERS[coverId] || BOOK_COVERS.Cosmos;
  const bookTransform = pose === 'peeking'
    ? 'translate(0 -12) rotate(-5 128 170)'
    : pose === 'laughing'
      ? 'translate(0 -4) rotate(-13 128 170)'
      : pose === 'serious'
        ? 'translate(0 2) rotate(-4 128 170)'
        : 'rotate(-10 128 170)';
  return `<g class="sumi-mugi-book"><g transform="${bookTransform}">${rect(65, 116, 124, 104, sp, 10)}${rect(70, 120, 115, 98, WHITE, 7)}${rect(65, 127, 124, 93, c, 9)}${p('M75 127H86V220H75Q65 220 65 210V137Q65 127 75 127Z', sp)}${line('M75 144V161', '#FFF0CC', 4.8)}${motif}</g></g>`;
}

function faceSvg(pose, dark) {
  const laughing = pose === 'laughing';
  const serious = pose === 'serious';
  const fainted = pose === 'fainted';
  const sleeping = pose === 'sleeping';
  const searching = pose === 'searching';
  const waiting = pose === 'waiting';
  const celebrating = pose === 'celebrating';
  const peeking = pose === 'peeking';
  const sipping = pose === 'sipping';

  const skin = dark ? YELLOW_NIGHT : YELLOW;
  const iris = dark ? '#75A852' : '#80AF5F';
  const headTransform = laughing
    ? 'translate(0 -7) rotate(-10 128 115)'
    : serious
      ? 'translate(0 3) rotate(0 128 115)'
      : fainted
        ? 'translate(0 6) rotate(14 128 115)'
        : sleeping
          ? 'translate(0 7) rotate(-10 128 115)'
          : peeking
            ? 'translate(0 20) rotate(-2 128 115)'
            : searching
              ? 'rotate(4 128 115)'
              : 'rotate(-5 128 115)';

  // Classical chiaroscuro shadow across top of head in Dark Mode / Battle-Face
  const darkShade = (dark || serious)
    ? `<path class="sumi-chiaroscuro" d="M61 93C64 52 87 28 128 28C169 28 192 52 195 93C180 76 156 68 128 68C100 68 76 76 61 93Z" fill="#171422" opacity="${serious ? '0.32' : '0.18'}"/>`
    : '';

  let eyes;
  if (laughing) {
    // Signature convulsive Milk Frog laugh: tightly squeezed crescent laugh-eyes!
    eyes = `<g class="sumi-mugi-eyes sumi-laugh-eyes">
      <g class="sumi-eye-l"><circle cx="91.5" cy="81" r="17" fill="${iris}"/><path d="M79 84Q91.5 70 104 84" stroke="#101416" stroke-width="4.8" stroke-linecap="round" fill="none"/></g>
      <g class="sumi-eye-r"><circle cx="164.5" cy="81" r="17" fill="${iris}"/><path d="M152 84Q164.5 70 177 84" stroke="#101416" stroke-width="4.8" stroke-linecap="round" fill="none"/></g>
    </g>`;
  } else if (fainted) {
    // Laughed so hard it passed out: blank tiny hollow rings ◎ ◎
    eyes = `<g class="sumi-mugi-eyes">
      <g class="sumi-eye-l"><circle cx="91.5" cy="81" r="17" fill="${iris}"/><circle cx="91.5" cy="81" r="7.2" fill="none" stroke="#101416" stroke-width="3.6"/><circle cx="91.5" cy="81" r="2" fill="#101416"/></g>
      <g class="sumi-eye-r"><circle cx="164.5" cy="81" r="17" fill="${iris}"/><circle cx="164.5" cy="81" r="7.2" fill="none" stroke="#101416" stroke-width="3.6"/><circle cx="164.5" cy="81" r="2" fill="#101416"/></g>
    </g>`;
  } else if (sleeping) {
    eyes = `<g class="sumi-mugi-eyes">
      <g class="sumi-eye-l"><circle cx="91.5" cy="81" r="17" fill="${iris}"/><path d="M81 82Q91.5 91 102 82" stroke="#101416" stroke-width="4.2" stroke-linecap="round" fill="none"/></g>
      <g class="sumi-eye-r"><circle cx="164.5" cy="81" r="17" fill="${iris}"/><path d="M154 82Q164.5 91 175 82" stroke="#101416" stroke-width="4.2" stroke-linecap="round" fill="none"/></g>
    </g>`;
  } else if (celebrating) {
    eyes = `<g class="sumi-mugi-eyes">
      <g class="sumi-eye-l"><circle cx="91.5" cy="81" r="17" fill="${iris}"/><path d="M81 84Q91.5 72 102 84" stroke="#101416" stroke-width="4.4" stroke-linecap="round" fill="none"/></g>
      <g class="sumi-eye-r"><circle cx="164.5" cy="81" r="17" fill="${iris}"/><path d="M154 84Q164.5 72 175 84" stroke="#101416" stroke-width="4.4" stroke-linecap="round" fill="none"/></g>
    </g>`;
  } else if (serious) {
    // "秒开战斗脸" (instant battle-face): flat heavy upper lids + laser-locked deadpan stare!
    eyes = `<g class="sumi-mugi-eyes sumi-serious-eyes">
      <g class="sumi-eye-l">
        <circle cx="91.5" cy="81" r="17" fill="${iris}"/>
        <g class="sumi-pupil-l"><circle cx="92.5" cy="83" r="8.2" fill="#0B0D10"/><circle cx="89.5" cy="80" r="2.2" fill="${WHITE}" opacity="0.8"/></g>
        <path d="M74 71L109 77" stroke="${skin}" stroke-width="8" stroke-linecap="round"/>
        <path d="M75 73L108 78" stroke="#191A18" stroke-width="3.6" stroke-linecap="round"/>
      </g>
      <g class="sumi-eye-r">
        <circle cx="164.5" cy="81" r="17" fill="${iris}"/>
        <g class="sumi-pupil-r"><circle cx="163.5" cy="83" r="8.2" fill="#0B0D10"/><circle cx="160.5" cy="80" r="2.2" fill="${WHITE}" opacity="0.8"/></g>
        <path d="M182 71L147 77" stroke="${skin}" stroke-width="8" stroke-linecap="round"/>
        <path d="M181 73L148 78" stroke="#191A18" stroke-width="3.6" stroke-linecap="round"/>
      </g>
    </g>`;
  } else if (sipping) {
    eyes = `<g class="sumi-mugi-eyes">
      <g class="sumi-eye-l"><circle cx="91.5" cy="81" r="17" fill="${iris}"/><line x1="77" y1="79" x2="106" y2="79" stroke="#101416" stroke-width="3.8" stroke-linecap="round"/><g class="sumi-pupil-l"><circle cx="91.5" cy="84" r="5" fill="#101416"/></g></g>
      <g class="sumi-eye-r"><circle cx="164.5" cy="81" r="17" fill="${iris}"/><line x1="150" y1="79" x2="179" y2="79" stroke="#101416" stroke-width="3.8" stroke-linecap="round"/><g class="sumi-pupil-r"><circle cx="164.5" cy="84" r="5" fill="#101416"/></g></g>
    </g>`;
  } else {
    // Authentic uncanny blank stare straight through the screen — zero thoughts behind these eyes.
    const pxL = searching ? 96 : waiting ? 93.5 : peeking ? 91.5 : 91.5;
    const pyL = searching ? 78 : waiting ? 80 : peeking ? 84 : 81.5;
    const pxR = searching ? 170 : waiting ? 167.5 : peeking ? 164.5 : 164.5;
    const pyR = searching ? 78 : waiting ? 80 : peeking ? 84 : 81.5;
    const pr = dark ? 9.2 : 10.2;
    const glint = dark ? `${dot(pxL - 3, pyL - 3, 2.2, WHITE)}` : '';
    const glintR = dark ? `${dot(pxR - 3, pyR - 3, 2.2, WHITE)}` : '';
    eyes = `<g class="sumi-mugi-eyes">
      <g class="sumi-eye-l">
        <circle cx="91.5" cy="81" r="17" fill="${iris}"/>
        <g class="sumi-pupil-l"><circle cx="${pxL}" cy="${pyL}" r="${pr}" fill="#0D1014"/>${glint}</g>
      </g>
      <g class="sumi-eye-r">
        <circle cx="164.5" cy="81" r="17" fill="${iris}"/>
        <g class="sumi-pupil-r"><circle cx="${pxR}" cy="${pyR}" r="${pr}" fill="#0D1014"/>${glintR}</g>
      </g>
    </g>`;
  }

  let mouth;
  if (laughing) {
    // Wide-open hysterical laugh mouth with tongue!
    mouth = `<g class="sumi-laugh-mouth">
      <path d="M101 97Q128 94 155 97C156 119 144 127 128 127S100 119 101 97Z" fill="#591621" stroke="#191A18" stroke-width="3.2" stroke-linejoin="round"/>
      <ellipse cx="128" cy="119" rx="14" ry="6.5" fill="#FF7C8B"/>
    </g>`;
  } else if (fainted) {
    mouth = '<ellipse cx="128" cy="107" rx="8" ry="6" fill="#591621" stroke="#191A18" stroke-width="3"/>';
  } else if (serious) {
    mouth = '<path d="M112 106Q128 102 144 106" stroke="#191A18" stroke-width="3.8" stroke-linecap="round" fill="none"/>';
  } else if (celebrating) {
    mouth = '<path d="M112 100Q128 113 144 100" stroke="#191A18" stroke-width="3.8" stroke-linecap="round" fill="none"/>';
  } else {
    // Iconic flat uncanny mouth
    mouth = '<path d="M110 103Q128 104.5 146 103" stroke="#191A18" stroke-width="3.7" stroke-linecap="round" fill="none"/>';
  }

  return `<g class="sumi-mugi-head"><g transform="${headTransform}">
    <path d="M44 155C45 132 59 119 61 93C64 52 87 28 128 28C169 28 192 52 195 93C197 119 211 132 212 155Z" fill="${skin}"/>
    ${darkShade}
    ${eyes}
    ${mouth}
  </g></g>`;
}

function extrasSvg(pose, dark) {
  if (pose === 'sleeping') {
    return `<g class="sumi-frog-zzz" fill="none" stroke="${dark ? '#9CA4BE' : '#80AF5F'}" stroke-linecap="round" stroke-linejoin="round">
      <path d="M196 52H212L196 68H212" stroke-width="4"/>
      <path d="M216 32H228L216 44H228" stroke-width="3.2" opacity="0.65"/>
    </g>`;
  }
  if (pose === 'searching') {
    return `<g class="sumi-frog-loupe" transform="translate(184 142) rotate(22)">
      <circle cx="0" cy="0" r="21" fill="${dark ? '#23303C' : '#EBF7FF'}" fill-opacity="0.88" stroke="${dark ? '#A7B6C8' : '#3A4B5C'}" stroke-width="5.5"/>
      <path d="M-9 -7A12 12 0 0 1 6 -10" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round" fill="none"/>
      <path d="M15 15L32 32" stroke="${dark ? '#A7B6C8' : '#3A4B5C'}" stroke-width="7" stroke-linecap="round"/>
    </g>`;
  }
  if (pose === 'waiting') {
    return `<g class="sumi-frog-wait">${star(206, 54, 9, '#80AF5F')}${dot(219, 76, 3.6, PINK)}</g>`;
  }
  if (pose === 'celebrating') {
    return `<g class="sumi-frog-confetti">${star(48, 48, 9, '#F76051')}${star(212, 48, 10, '#E8B94A')}</g>`;
  }
  if (pose === 'sipping') {
    return `<g class="sumi-frog-tea" transform="translate(188 164)">
      <path d="M6 -20Q10 -28 6 -36M16 -18Q20 -26 16 -34" stroke="#80AF5F" stroke-width="3" stroke-linecap="round" fill="none" opacity="0.72"/>
      <path d="M-4 -10H28V12C28 22 21 28 12 28S-4 22 -4 12Z" fill="${dark ? '#2E3142' : '#FFFDF3'}" stroke="${dark ? '#9CA4BE' : '#7A6552'}" stroke-width="3.2" stroke-linejoin="round"/>
      <path d="M28 -4H34A7 7 0 0 1 34 10H28" fill="none" stroke="${dark ? '#9CA4BE' : '#7A6552'}" stroke-width="3.2" stroke-linecap="round"/>
      <ellipse cx="12" cy="-9" rx="13" ry="3.5" fill="#9BC472"/>
    </g>`;
  }
  if (pose === 'welcoming') {
    return `<g class="sumi-frog-sparkle">${star(206, 50, 8, '#F5B942')}</g>`;
  }
  if (pose === 'peeking') {
    return `<g class="sumi-frog-peek-spark">${dot(208, 52, 3.2, '#80AF5F')}</g>`;
  }
  if (pose === 'laughing') {
    // Subtle motion shake lines around shoulders when laughing hysterically
    const c = dark ? '#E5C77A' : '#191A18';
    return `<g class="sumi-laugh-lines" fill="none" stroke="${c}" stroke-width="3.4" stroke-linecap="round" opacity="0.55">
      <path d="M28 98Q22 110 28 122"/><path d="M228 96Q234 108 228 120"/>
    </g>`;
  }
  return '';
}

function innerSvg(pose, coverId, dark) {
  const { body, hands } = bodyAndHandsSvg(dark, pose);
  const tileBg = dark ? '#181A22' : '#FFFCF5';
  return `<rect class="sumi-frog-bg" width="256" height="256" rx="58" fill="${tileBg}"/>
    <g class="sumi-frog-shell">
      ${faceSvg(pose, dark)}
      <g class="sumi-frog-body">${body}</g>
      ${bookSvg(coverId, pose)}
      <g class="sumi-frog-hands">${hands}</g>
      ${extrasSvg(pose, dark)}
    </g>`;
}

function mark(pose = 'reading', coverId = currentCoverId(), dark = isNightFrogMode()) {
  const safePose = VALID_POSES.includes(pose) ? pose : 'reading';
  const safeCover = BOOK_COVERS[coverId] ? coverId : 'Cosmos';
  const mode = dark ? 'night' : 'day';
  return `<svg class="sumi-mugi sumi-frog is-${mode}" data-frog-pose="${safePose}" data-frog-cover="${safeCover}" data-frog-mode="${mode}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="112" height="112" aria-hidden="true" focusable="false">
    ${innerSvg(safePose, safeCover, dark)}
  </svg>`;
}

export function mugiMark(pose = 'reading', coverId, opts) {
  const dark = typeof opts?.dark === 'boolean' ? opts.dark : isNightFrogMode();
  return mark(pose, coverId || currentCoverId(), dark);
}

export function milkFrogMark(pose = 'reading', coverId, opts) {
  return mugiMark(pose, coverId, opts);
}

/** Close-up circular Milk Frog head SVG for compact UI controls like the reader scrubber thumb. */
export function milkFrogHeadMark(pose = 'reading', dark = isNightFrogMode()) {
  const safePose = VALID_POSES.includes(pose) ? pose : 'reading';
  const tileBg = dark ? '#181A22' : '#FFF4C8';
  const mode = dark ? 'night' : 'day';
  return `<svg class="sumi-mugi sumi-frog sumi-frog-head-only is-${mode}" data-frog-pose="${safePose}" data-frog-mode="${mode}" xmlns="http://www.w3.org/2000/svg" viewBox="42 20 172 142" width="28" height="28" aria-hidden="true" focusable="false">
    <rect class="sumi-frog-bg" x="42" y="20" width="172" height="142" rx="71" fill="${tileBg}"/>
    ${faceSvg(safePose, dark)}
  </svg>`;
}

/** Swap close-up head pose on the reader scrubber thumb cleanly. */
export function updateFrogScrubberHead(riderEl, pose = 'reading') {
  if (!riderEl) return;
  const dark = isNightFrogMode();
  const mode = dark ? 'night' : 'day';
  const svg = riderEl.querySelector('svg.sumi-frog-head-only');
  if (svg && svg.dataset.frogPose === pose && svg.dataset.frogMode === mode) return;
  riderEl.innerHTML = milkFrogHeadMark(pose, dark);
}

/** Hidden bottom-of-shelf Milk Frog peeker (only visible when Milk Frog Skin is active). */
export function shelfPeekerHtml() {
  return `<div class="sumi-shelf-peeker" data-shelf-peeker="1">
    <button type="button" class="sumi-shelf-peeker-btn" data-frog-interactive="1" data-frog-base-pose="reading" aria-label="书架底部的奶蛙">
      ${mark('reading')}
    </button>
  </div>`;
}

/** Observe bottom-of-shelf peeker so it quietly rises only once the user scrolls to the end. */
export function bindShelfPeeker(container) {
  if (!container) return;
  const peeker = container.querySelector('[data-shelf-peeker]');
  if (!peeker || peeker.dataset.peekerObserved === '1') return;
  peeker.dataset.peekerObserved = '1';
  if (typeof IntersectionObserver !== 'function') {
    peeker.classList.add('is-peeking');
    return;
  }
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        peeker.classList.add('is-peeking');
      } else {
        peeker.classList.remove('is-peeking');
      }
    }
  }, { threshold: 0.25 });
  io.observe(peeker);
}

function swapPose(svg, pose, coverId = currentCoverId(), dark = isNightFrogMode()) {
  if (!svg) return;
  const safeCover = BOOK_COVERS[coverId] ? coverId : 'Cosmos';
  const mode = dark ? 'night' : 'day';
  svg.dataset.frogPose = pose;
  svg.dataset.frogCover = safeCover;
  svg.dataset.frogMode = mode;
  svg.classList.toggle('is-night', dark);
  svg.classList.toggle('is-day', !dark);
  svg.innerHTML = innerSvg(pose, safeCover, dark);
}

/** Sync every Milk Frog SVG currently mounted in the DOM when cover OR day/night mode changes. */
export function refreshMilkFrogs(coverId = currentCoverId()) {
  if (typeof document === 'undefined') return;
  const safeCover = BOOK_COVERS[coverId] ? coverId : 'Cosmos';
  const dark = isNightFrogMode();
  const mode = dark ? 'night' : 'day';
  document.querySelectorAll('svg.sumi-frog[data-frog-pose]').forEach((svg) => {
    const pose = svg.dataset.frogPose || 'reading';
    if (svg.classList.contains('sumi-frog-head-only')) {
      if (svg.dataset.frogMode === mode) return;
      const parent = svg.parentElement;
      if (parent) parent.innerHTML = milkFrogHeadMark(pose, dark);
      return;
    }
    if (svg.dataset.frogCover === safeCover && svg.dataset.frogMode === mode) return;
    swapPose(svg, pose, safeCover, dark);
  });
}

/** Subtle silent reaction on the quiet in-UI Milk Frog when theme or cover changes. */
export function pulseHeaderFrog(kind = 'wink') {
  if (typeof document === 'undefined') return;
  refreshMilkFrogs();
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (reduced) return;
  const cls = kind === 'swap' ? 'is-cover-swap' : 'is-battle-snap';
  document.querySelectorAll('.sumi-header-frog, #sidebar-nav .brand-mark').forEach((el) => {
    const svg = el.querySelector('svg.sumi-frog');
    el.classList.remove('is-cover-swap', 'is-battle-snap');
    void el.offsetWidth;
    el.classList.add(cls);
    if (kind !== 'swap' && svg && isNightFrogMode()) {
      const prev = svg.dataset.frogPose || 'reading';
      swapPose(svg, 'serious', currentCoverId(), true);
      window.setTimeout(() => {
        if (svg.isConnected && svg.dataset.frogPose === 'serious') swapPose(svg, prev, currentCoverId(), isNightFrogMode());
      }, 480);
    }
    window.setTimeout(() => el.classList.remove(cls), 540);
  });
}

/** Quiet, bubble-free interactive Milk Frog mark. */
export function frogInteractiveArt(pose = 'reading', { label = '奶蛙', size = 'quiet' } = {}) {
  const cls = size ? `sumi-frog-stage is-${size}` : 'sumi-frog-stage';
  return `<div class="${cls}" data-frog-interactive="1" data-frog-base-pose="${pose}">
    <button type="button" class="sumi-frog-tap" aria-label="${label}">
      ${mark(pose)}
    </button>
  </div>`;
}

/** Quiet inline header frog badge (phone portrait landing anchor for Icon -> App morph). */
export function headerFrogBadge() {
  return `<button type="button" class="sumi-header-frog" data-frog-interactive="1" data-frog-base-pose="reading" aria-label="Sumi">
    ${mark('reading')}
  </button>`;
}

/**
 * Authentic Milk Frog tap soul ("点一下就狂笑 → 秒开战斗脸 → 连点笑晕再诈尸坐直"):
 * - Tap 1: Immediate hysterical convulsive laugh (0.65s) -> 0.05s instant snap back to blank deadpan stare!
 * - Tap 2: Instant "battle-face" serious stare snap!
 * - Tap 3: Hysterical laugh -> faints sideways 90deg -> snaps bolt upright back to deadpan stare!
 */
export function bindFrogInteractions(root, { onHaptic } = {}) {
  if (!root) return;
  root.querySelectorAll('[data-frog-interactive]').forEach((node) => {
    if (node.dataset.frogBound === '1') return;
    node.dataset.frogBound = '1';
    const btn = node.matches('button') ? node : node.querySelector('.sumi-frog-tap');
    if (!btn) return;

    const basePose = node.dataset.frogBasePose || 'reading';
    let count = 0;
    let timer1 = 0;
    let timer2 = 0;

    btn.addEventListener('click', () => {
      count += 1;
      window.clearTimeout(timer1);
      window.clearTimeout(timer2);
      const svg = btn.querySelector('svg.sumi-frog');
      const cover = currentCoverId();
      const dark = isNightFrogMode();
      btn.classList.remove('is-convulse', 'is-battle-snap', 'is-fainted');
      void btn.offsetWidth;

      const phase = count % 3;
      if (phase === 1) {
        // Tap 1: Sudden hysterical convulsive laugh -> instant deadpan snapback
        swapPose(svg, 'laughing', cover, dark);
        btn.classList.add('is-convulse');
        if (typeof onHaptic === 'function') onHaptic('light');
        timer1 = window.setTimeout(() => {
          btn.classList.remove('is-convulse');
          swapPose(svg, basePose, currentCoverId(), isNightFrogMode());
        }, 660);
      } else if (phase === 2) {
        // Tap 2: Instant "秒开战斗脸" (dead-serious stare lock)
        swapPose(svg, 'serious', cover, dark);
        btn.classList.add('is-battle-snap');
        if (typeof onHaptic === 'function') onHaptic('medium');
        timer1 = window.setTimeout(() => {
          btn.classList.remove('is-battle-snap');
          swapPose(svg, basePose, currentCoverId(), isNightFrogMode());
        }, 620);
      } else {
        // Tap 3: Laughs too hard -> faints sideways -> snaps bolt upright!
        swapPose(svg, 'laughing', cover, dark);
        btn.classList.add('is-convulse');
        if (typeof onHaptic === 'function') onHaptic('success');
        timer1 = window.setTimeout(() => {
          btn.classList.remove('is-convulse');
          swapPose(svg, 'fainted', currentCoverId(), isNightFrogMode());
          btn.classList.add('is-fainted');
          timer2 = window.setTimeout(() => {
            btn.classList.remove('is-fainted');
            swapPose(svg, basePose, currentCoverId(), isNightFrogMode());
          }, 560);
        }, 420);
      }
    });
  });
}

function findLaunchAnchor() {
  if (typeof document === 'undefined') return null;
  const candidates = [
    document.querySelector('#sidebar-nav .brand-mark'),
    document.querySelector('.sumi-header-frog'),
  ];
  for (const el of candidates) {
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width >= 16 && rect.height >= 16) return el;
  }
  return null;
}

let started = false;
let introReady = false;
let onIntroReady = null;

/** Notify the launch choreography that the first screen has mounted its target anchor. */
export function signalIntroReady() {
  introReady = true;
  if (typeof onIntroReady === 'function') {
    const fn = onIntroReady;
    onIntroReady = null;
    fn();
  }
}

/**
 * Authentic Milk Frog Launch Choreography (zero cheesy slogans — pure contrast & timing):
 * - Day mode: Dead-still blank eye contact (0..440ms) -> suddenly snaps into hysterical convulsive laugh
 *   above solemn serif "Sumi" (440..1040ms) -> instant 0.06s snap back to blank face -> FLIP flight into header!
 * - Night mode (reversed psychology): Caught ALREADY convulsing with laughter in the dark spotlight (0..500ms) ->
 *   notices you looking -> 0.05s instant "秒开战斗脸" (dead-serious frozen stare) -> calmly flies into header!
 */
export function playMugiIntro() {
  if (started || !document.body) return;
  started = true;
  const key = 'sumi.mugi.intro';
  try {
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, '1');
  } catch { /* Storage disabled: module guard still prevents repeats. */ }
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (motion.matches || document.hidden) return;

  const cover = currentCoverId();
  const dark = isNightFrogMode();
  const appEl = document.getElementById('app');
  const curtain = document.createElement('div');
  curtain.className = `sumi-intro ${dark ? 'is-night' : 'is-day'}`;
  curtain.setAttribute('aria-hidden', 'true');
  curtain.style.setProperty('--intro-accent', coverAccentColor(cover));

  // Day starts dead-still staring; Night starts caught mid-laugh in the dark!
  const initialPose = dark ? 'laughing' : 'reading';
  curtain.innerHTML = `<div class="sumi-intro-stage">
    <div class="sumi-intro-halo"></div>
    <div class="sumi-intro-icon${dark ? ' is-convulse' : ' is-stare-lock'}">${mark(initialPose, cover, dark)}</div>
    <div class="sumi-intro-brand">
      <span class="sumi-wordmark">Sumi</span>
    </div>
  </div>`;

  const events = new AbortController();
  const capture = { capture: true, signal: events.signal };
  let landedAnchor = null;
  let minElapsed = false;
  let flightStarted = false;
  let beatTimer = 0;
  let snapTimer = 0;
  let minTimer = 0;
  let maxTimer = 0;
  let finishTimer = 0;

  function finish() {
    window.clearTimeout(beatTimer);
    window.clearTimeout(snapTimer);
    window.clearTimeout(minTimer);
    window.clearTimeout(maxTimer);
    window.clearTimeout(finishTimer);
    onIntroReady = null;
    events.abort();
    if (landedAnchor) {
      landedAnchor.style.visibility = '';
      landedAnchor.classList.remove('is-landed');
      void landedAnchor.offsetWidth;
      landedAnchor.classList.add('is-landed');
      const target = landedAnchor;
      window.setTimeout(() => target.classList.remove('is-landed'), 300);
      landedAnchor = null;
    }
    if (appEl) appEl.classList.remove('sumi-app-entering');
    curtain.remove();
  }
  function consume(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function skip(event) {
    consume(event);
    finish();
  }

  function startFlight() {
    if (flightStarted || !curtain.isConnected) return;
    flightStarted = true;
    window.clearTimeout(maxTimer);
    onIntroReady = null;
    const iconBox = curtain.querySelector('.sumi-intro-icon');
    const svg = iconBox?.querySelector('svg.sumi-frog');
    if (iconBox) iconBox.classList.remove('is-convulse', 'is-stare-lock', 'is-battle-snap');
    // Snap cleanly back to blank reading face right as it launches into the header (acting like nothing happened!)
    if (svg) swapPose(svg, 'reading', cover, dark);

    const anchor = findLaunchAnchor();
    if (iconBox && anchor) {
      const from = iconBox.getBoundingClientRect();
      const to = anchor.getBoundingClientRect();
      const dx = (to.left + to.width / 2) - (from.left + from.width / 2);
      const dy = (to.top + to.height / 2) - (from.top + from.height / 2);
      const scale = Math.max(0.18, Math.min(1, to.width / Math.max(1, from.width)));
      iconBox.style.setProperty('--intro-dx', `${dx.toFixed(1)}px`);
      iconBox.style.setProperty('--intro-dy', `${dy.toFixed(1)}px`);
      iconBox.style.setProperty('--intro-scale', scale.toFixed(4));
      anchor.style.visibility = 'hidden';
      landedAnchor = anchor;
      curtain.classList.add('has-anchor');
    }
    if (appEl) {
      appEl.classList.add('sumi-app-entering');
    }
    curtain.classList.add('is-flying');
    finishTimer = window.setTimeout(finish, 540);
  }

  function tryFly() {
    if (minElapsed && introReady) {
      requestAnimationFrame(() => requestAnimationFrame(startFlight));
    }
  }

  try {
    window.addEventListener('keydown', skip, capture);
    window.addEventListener('pagehide', finish, capture);
    document.addEventListener('visibilitychange', finish, capture);
    motion.addEventListener('change', finish, capture);
    curtain.addEventListener('pointerdown', consume, capture);
    curtain.addEventListener('pointerup', consume, capture);
    curtain.addEventListener('click', skip, capture);
    curtain.addEventListener('touchend', skip, { ...capture, passive: false });
    document.body.append(curtain);

    const iconBox = curtain.querySelector('.sumi-intro-icon');
    const svg = iconBox?.querySelector('svg.sumi-frog');

    if (!dark) {
      // DAY ACT 2 (440ms): Breaks deadpan stare -> sudden hysterical convulsive laugh!
      beatTimer = window.setTimeout(() => {
        if (!curtain.isConnected || flightStarted) return;
        iconBox.classList.remove('is-stare-lock');
        swapPose(svg, 'laughing', cover, false);
        iconBox.classList.add('is-convulse');
      }, 440);
      // DAY ACT 2.5 (1040ms): Instant 0.06s snap back to deadpan blank stare before flying!
      snapTimer = window.setTimeout(() => {
        if (!curtain.isConnected || flightStarted) return;
        iconBox.classList.remove('is-convulse');
        swapPose(svg, 'reading', cover, false);
      }, 1040);
    } else {
      // NIGHT ACT 2 (500ms): Caught laughing in the dark -> instant 0.05s "秒开战斗脸" freeze!
      beatTimer = window.setTimeout(() => {
        if (!curtain.isConnected || flightStarted) return;
        iconBox.classList.remove('is-convulse');
        swapPose(svg, 'serious', cover, true);
        iconBox.classList.add('is-battle-snap');
      }, 500);
    }

    onIntroReady = tryFly;
    minTimer = window.setTimeout(() => {
      minElapsed = true;
      tryFly();
    }, 1120);
    maxTimer = window.setTimeout(() => {
      requestAnimationFrame(() => requestAnimationFrame(startFlight));
    }, 1700);
  } catch {
    finish();
  }
}
