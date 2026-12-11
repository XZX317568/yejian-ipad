# v7.3 UI Polish Independent Falsifier Report

- **Date:** 2026-12-12
- **Target:** `rust-reader/target/debug/yejian-desktop.exe` + `rust-reader/web-ui`
- **Verdict:** **FAIL (BLOCKED)** — 2 critical narrow-viewport (`375×1180`) reader geometry assertions failed (`#reader-bottombar` height `144px > 125px`, and `#reader-split-full-btn.reader-split-pill` overlaps `#reader-bottombar` by `14px`).

---

## 1. Acceptance Criteria Summary

| # | Criterion | Expected | Actual (Exact Pixels / Counts) | Status |
|---|---|---|---|---|
| 1 | `node --check` on all 29 JS files (`js/*.js` + `js/views/*.js`) | `29 / 29` pass, `0` errors | `29 / 29` passed, `0` failures | **PASS** |
| 2 | CBZ fixture (`ComicInfo.xml` + 3 valid PNGs) import & progress PUT | Imported + `PUT /api/reader/:bookId/progress { page: 1 }` HTTP `200` | Imported `葬送的芙莉莲 Vol.01` (`author: "山田钟人 / 阿部司"`, 3 pages, 4 books total); progress PUT HTTP `200` (`current_page: 1`, `completed: false`) | **PASS** |
| 3 | Library `820×1180`: `.book-card-menu-btn` count | `=== 0` | `0` (cover art 100% pure) | **PASS** |
| 4 | Library `820×1180`: `.book-card-head .book-card-inline-menu` count | `>= 4` | `4` | **PASS** |
| 5 | Library `820×1180`: `.hero-resume.has-ambient` visible | Visible | Visible (`x: 20, y: 101.52, w: 780, h: 210`) | **PASS** |
| 6 | Library `820×1180`: `.library-unified-strip` visible & `[data-action="open-moments-gallery"]` present | Visible & present | Strip visible (`x: 20, y: 331.52, w: 780, h: 92`); moments trigger present (`x: 96, y: 389.52, w: 106, h: 34`) | **PASS** |
| 7 | Library `820×1180`: horizontal overflow | `scrollWidth <= 821` | `scrollWidth = 820` | **PASS** |
| 8 | Library `820×1180`: click `.book-card-inline-menu` opens & closes action sheet/modal | Opens & closes cleanly | Opened `.modal-backdrop.is-sheet` (`820×1180`) + `.modal-panel[role="dialog"]` (`440×1180`); closed to `0` open modals | **PASS** |
| 9 | Library `1180×820` (landscape): horizontal overflow | `scrollWidth <= 1181` | `scrollWidth = 1165` | **PASS** |
| 10 | Reader `820×1180` (page 1 wide spread `1600×900`): `splitPill.bottom <= bottombar.top - 4` | `<= 1062` | `#reader-split-full-btn.reader-split-pill` bottom `1034`, `#reader-bottombar` top `1066` → gap **`+32px`** | **PASS** |
| 11 | Reader `820×1180`: horizontal overflow | `scrollWidth <= 821` | `scrollWidth = 820` | **PASS** |
| 12 | Reader `375×1180`: `#reader-bottombar` height | `<= 125px` | **`144px`** (`x: 8, y: 1022, w: 359, h: 144, bottom: 1166`) — exceeds limit by **`+19px`** | **FAIL** |
| 13 | Reader `375×1180`: `splitPill.bottom <= bottombar.top - 4` | `<= 1018` | `#reader-split-full-btn.reader-split-pill` bottom **`1036`** (`top: 1000, h: 36`) vs `#reader-bottombar` top **`1022`** → **OVERLAPS by `14px`** (`gap = -14px`, misses `4px` clearance by **`18px`**) | **FAIL** |
| 14 | Reader `375×1180`: `.reader-book-title` dimensions | `width >= 120 && height <= 30` | `width = 131.81px`, `height = 20.72px` (`"葬送的芙莉莲 Vol.01"`) | **PASS** |
| 15 | Reader `375×1180`: horizontal overflow | `scrollWidth <= 376` | `scrollWidth = 375` | **PASS** |
| 16 | Runtime errors across full flow | `0` `console.error`, `0` `pageerror`, `0` HTTP `>= 400` | `0` `console.error`, `0` `pageerror`, `0` HTTP `>= 400` | **PASS** |

---

## 2. Failure Details & Reproduction Evidence

### Failure A — `#reader-bottombar` height is `144px` at `375×1180` (target `<= 125px`)
- **Measured rect at `375×1180`:** `{ x: 8, y: 1022, width: 359, height: 144, top: 1022, right: 367, bottom: 1166, left: 8 }`
- **Comparison with `820×1180`:** At `820×1180`, `#reader-bottombar` is `100px` tall (`top: 1066, bottom: 1166`). At `375×1180`, the bottom bar grows by `+44px` to `144px`, exceeding the `<= 125px` budget by `19px`.

### Failure B — `#reader-split-full-btn.reader-split-pill` collides with `#reader-bottombar` at `375×1180`
- **Measured rects at `375×1180`:**
  - `#reader-split-full-btn.reader-split-pill` (`"右半跨页 · 看完整跨页"`): `{ x: 112.29, y: 1000, width: 150.42, height: 36, top: 1000, right: 262.71, bottom: 1036, left: 112.29 }`
  - `#reader-bottombar`: `{ x: 8, y: 1022, width: 359, height: 144, top: 1022, right: 367, bottom: 1166, left: 8 }`
- **Overlap:** `bottombar.top (1022) - splitPill.bottom (1036) = -14px`.
- **Root cause hypothesis (from observed geometry):** Notice `splitPill.bottom` barely moved between `820×1180` (`1034px`, i.e., `146px` from viewport bottom `1180`) and `375×1180` (`1036px`, i.e., `144px` from viewport bottom `1180`), while `#reader-bottombar.top` rose from `1066px` to `1022px` because the bar expanded from `100px` to `144px` height. Both shrinking `#reader-bottombar` to `<= 125px` AND raising `.reader-split-pill`'s `bottom` offset on narrow viewports (or deriving it from the bottom bar height CSS variable) are needed so `splitPill.bottom <= bottombar.top - 4` holds reliably.

---

## 3. Artifacts Preserved

- `.scratch/v73-shots/01-library-820.png` (Library portrait `820×1180` @2x)
- `.scratch/v73-shots/02-library-1180.png` (Library landscape `1180×820` @2x)
- `.scratch/v73-shots/03-reader-375.png` (Reader page 1 wide spread `375×1180` @2x — updated in Round 2 below)
- `.scratch/v73-run/` removed after killing spawned `yejian-desktop.exe` and headless Chrome processes.

---

## Round 2 Re-Verification

- **Verdict:** **PASS** — Both previously failed narrow-viewport (`375×1180`) reader geometry criteria and all regression checks passed with `0` runtime errors.
- **Setup:** Booted `rust-reader/target/debug/yejian-desktop.exe` on port `18702` (`--data-dir .scratch/v73-r2/data`, `--ui-dir rust-reader/web-ui`, `--no-open`), imported fresh CBZ fixture (`ComicInfo.xml`: `<Title>葬送的芙莉莲 Vol.01</Title><Manga>YesAndRightToLeft</Manga><Pages><Page Image="1" DoublePage="true"/></Pages>` + 3 PNGs `600×900`, `1600×900`, `600×900`), set progress to page `1` via `PUT /api/reader/:bookId/progress` (HTTP `200`), and verified Reader page `1` (`2 / 3 · 右半`) with HUD visible in headless Chrome CDP (`deviceScaleFactor: 2`).

| Criterion | Viewport | Expected | Actual (Exact Pixels / Counts) | Status |
|---|---|---|---|---|
| `splitPill.bottom <= bottombar.top - 4` | `820×1180` | `<= 1062` | `#reader-split-full-btn.reader-split-pill` `{ x: 334.79, y: 998, w: 150.42, h: 36, bottom: 1034 }` vs `#reader-bottombar` `{ x: 70, y: 1066, w: 680, h: 100, bottom: 1166 }` → gap **`+32px`** | **PASS** |
| Horizontal overflow (`scrollWidth`) | `820×1180` | `<= 821` | `scrollWidth = 820` | **PASS** |
| `#reader-bottombar` height | `375×1180` | `<= 125px` | **`96px`** (`{ x: 8, y: 1070, w: 359, h: 96, top: 1070, right: 367, bottom: 1166, left: 8 }`, down `-48px` from Round 1's `144px`) | **PASS** |
| `splitPill.bottom <= bottombar.top - 4` | `375×1180` | `<= 1066` | `#reader-split-full-btn.reader-split-pill` `{ x: 112.29, y: 1000, w: 150.42, h: 36, top: 1000, right: 262.71, bottom: 1036, left: 112.29 }` vs `#reader-bottombar` `top: 1070` → gap **`+34px`** (fixed from `-14px` overlap) | **PASS** |
| `.reader-book-title` dimensions | `375×1180` | `width >= 120 && height <= 30` | `width = 131.81px`, `height = 20.72px` (`{ x: 60, y: 11.5, right: 191.81, bottom: 32.22 }`, `"葬送的芙莉莲 Vol.01"`) | **PASS** |
| Horizontal overflow (`scrollWidth`) | `375×1180` | `<= 376` | `scrollWidth = 375` | **PASS** |
| Runtime errors | All | `0` `console.error`, `0` `pageerror`, `0` HTTP `>= 400` | `0` `console.error`, `0` `pageerror`, `0` HTTP `>= 400` | **PASS** |

- **Artifacts & Cleanup:**
  - Updated `.scratch/v73-shots/03-reader-375.png` (`750×2360` @2x PNG, visually verified clean separation between split pill and bottom bar).
  - Killed spawned `yejian-desktop.exe` and headless Chrome processes and removed `.scratch/v73-r2/`.

