# V7.0.1 Independent Falsifier Verification Report

- **Date**: 2026-12-11
- **Verdict**: **PASS**
- **Test Harness**: Serialized offline Rust tests + Node v24.22.3 syntax & Chrome CDP headless E2E against freshly compiled `yejian-desktop.exe` (`--port 18692 --no-open --seed-demo`)

---

## 1. Static Syntax & Offline Rust Test Suite

| Suite | Passed | Failed | Ignored | Notes |
|---|---:|---:|---:|---|
| Web UI JS (`node --check`) | 28 | 0 | 0 | All `js/*.js` + `js/views/*.js` |
| `yejian-core` | 60 | 0 | 0 | 11 unit + 37 library + 6 reading_v3 + 6 relocation |
| `yejian-server` | 17 | 0 | 0 | 2 unit + 15 `server_api` integration |
| `yejian-sources` | 77 | 0 | 3 | 57 unit + 5 browser_fixture + 1 canvas_abi + 6 process_page_image + 8 unified_ecosystems (3 live/explicit ignored) |
| `yejian-translator` | 43 | 0 | 0 | 30 unit + 13 `translator_integration` |
| Doc-tests | 1 | 0 | 0 | `source-engine/src/lib.rs` |
| **Total** | **198 Rust + 28 JS** | **0** | **3** | `exitCode=0`, binary rebuilt cleanly (`yejian-desktop.exe`) |

---

## 2. Backend Fix Assertions (Live HTTP against `127.0.0.1:18692`)

1. **ComicInfo.xml Immediate Pre-population on Import (`opaque_001.cbz`)** — **PASS**
   - `POST /api/library/import` returned `200 OK` (`failed: []`).
   - Returned book immediately had `title === "葬送的芙莉莲 Vol.01"` (not `"opaque_001"`) and `author === "山田钟人 / 阿部司"`.
2. **OPDS 1.2 + OPDS-PSE `manga_key=` Query Parameter Compatibility** — **PASS**
   - Registered local inline mock OPDS 1.2 + PSE server via `POST /api/sources/opds/servers` (`200`, `id=mock_local`).
   - `POST /api/sources/opds:mock_local/browse` returned `200` with 1 entry.
   - `GET /api/sources/opds:mock_local/chapters?manga_key=<key>` returned **`200`** with PSE chapter metadata.
   - `GET /api/sources/opds:mock_local/manga?manga_key=<key>` returned **`200`** with manga details.

---

## 3. Chrome CDP Live UI & Bug-Fix Assertions (`25/25 PASS`)

### Runtime Hygiene
- `console.error`: **0**
- `pageerror` / uncaught exceptions: **0**
- HTTP `>= 400`: **0**

### Functional & Regression Fix Verifications
- **Library & Detail Metadata (`ComicInfo.xml`)** — **PASS**
  - `葬送的芙莉莲 Vol.01` rendered immediately on Library shelf (`bookId=44d917f7...`).
  - `#detail-comicinfo-card` rendered series `Frieren`, writer `山田钟人`, penciller `阿部司`, direction `日漫从右向左`, 1 double-page indicator, and TOC item `第 1 话 冒险的终点 · P2`.
- **Wide Spread Split-Half Geometry (1600×900 Page 1)** — **PASS**
  - `.page-media-frame.is-split-half.is-split-right` rendered with `frameW = 1610.0px`, `stageW = 805.0px` (**200.0%** ratio), `imgW = 1610.0px`.
  - `#reader-page-label` displayed `"2 / 3 · 右半"`.
- **BUG #1 Fix (Sharpen Filter Preserved Across Color Mode Switch)** — **PASS**
  - Set `#aa-sharpen = 50` (`input`), then clicked `#aa-colormode-seg [data-color-mode="deyellow"]`.
  - `.reader-page-img` inline `style.filter` retained `url("#yejian-unsharp-mask")` alongside deyellow:
    `brightness(106%) contrast(108%) saturate(72%) hue-rotate(-4deg) url("#yejian-unsharp-mask")`.
- **BUG #5 Fix (Ambient Stage Background Cleared in Webtoon Mode)** — **PASS**
  - Switching `#aa-dir-seg [data-dir="webtoon"]` yielded `#reader-stage` inline `style.background === ""`.
- **BUG #10 Fix (Bookmarks Drawer TOC + Immediate Scrubber Tick Sync)** — **PASS**
  - Bookmarks drawer rendered `ComicInfo.xml` TOC entry `"第 1 话 冒险的终点"`.
  - On page 0 (no pre-existing TOC tick), clicking `#bm-add-btn` immediately incremented `.scrubber-tick-dot` count from **1 → 2**.
  - *Note*: `.scrubber-tick-dot` deduplicates tick indices per page via `Set`, so adding a bookmark on page 1 (which already has a ComicInfo TOC tick) keeps 1 dot at page 1, while adding on page 0 immediately adds a new dot (`1 → 2`).

### Responsive Layout Overflow Checks (`scrollWidth <= innerWidth + 1`)
| View & Viewport | `scrollWidth` | `innerWidth` | Verdict |
|---|---:|---:|---|
| Library `820×1180` | 820 | 820 | PASS |
| Detail `820×1180` | 805 | 820 | PASS |
| Reader (split-half) `820×1180` | 805 | 820 | PASS |
| Reader (Split View) `375×1180` | 375 | 375 | PASS |
| Reader (landscape) `1180×820` | 1165 | 1180 | PASS |
| Library (landscape) `1180×820` | 1165 | 1180 | PASS |

---

## 4. Captured Screenshots (Preserved for Visual Review)

- `.scratch/v701-shots/01-library-820.png` (247.8 KB)
- `.scratch/v701-shots/02-detail-820.png` (357.9 KB)
- `.scratch/v701-shots/03-reader-820.png` (81.0 KB)
- `.scratch/v701-shots/04-reader-375.png` (68.0 KB)

---

## Round 2 Visual Verification

- **Verdict**: **FAIL (12/13 assertions passed; 1 overlap failure at `375×1180`)**
- **Target**: Fresh `yejian-desktop.exe` on `--port 18693`, headless Chrome CDP (`deviceScaleFactor: 2`), `ComicInfo.xml` RTL test CBZ (`001.png` 600×900, `002.png` 1600×900 wide spread, `003.png` 600×900), measured on page 1 (`2 / 3 · 右半`) with HUD visible.
- **Runtime Hygiene**: `console.error = 0`, `pageerror = 0`, HTTP `>= 400 = 0` (**PASS**).

### Measured Pixel Geometry

| Viewport | Check | Measured Values | Verdict |
|---|---|---|---|
| `820×1180` | `splitPill.bottom <= bottombar.top - 4` | `splitPill` (`#reader-split-full-btn`): `top=998, bottom=1034, w=150.42, h=36`; `bottombar` (`#reader-bottombar`): `top=1066, bottom=1166, w=680, h=100` (`gap = +32px`) | **PASS** |
| `820×1180` | `clientWidth === innerWidth` & `scrollWidth <= innerWidth + 1` | `clientWidth=820`, `innerWidth=820`, `scrollWidth=820` (no stray scrollbar) | **PASS** |
| `375×1180` | `.reader-book-title` (`width >= 120 && height <= 30`) | `width=131.81px`, `height=20.72px` (`top=11.5, bottom=32.22`, single clean line) | **PASS** |
| `375×1180` | `splitPill.bottom <= bottombar.top - 4` | `splitPill`: `top=940, bottom=976, w=150.42, h=36`; `bottombar`: `top=968, bottom=1166, w=359, h=198` (`gap = -8px`, **8px overlap**) | **FAIL** |
| `375×1180` | `scrollWidth <= 376` & `clientWidth === innerWidth` | `scrollWidth=375`, `clientWidth=375`, `innerWidth=375` | **PASS** |

- **Root Cause Observed at `375×1180`**: On narrow `375px` width, `#reader-bottombar` wraps its action controls onto multiple rows and grows to `height=198px` (`top=968`), while `.reader-split-pill` stays at `bottom=976` (`204px` from viewport bottom), overlapping `#reader-bottombar` by **8px** (needs at least `12px` more upward clearance to satisfy `gap >= 4px`).
- **Updated Screenshots**: `.scratch/v701-shots/03-reader-820.png` (99.1 KB), `.scratch/v701-shots/04-reader-375.png` (84.7 KB).

---

## Round 3 Visual Verification

- **Verdict**: **PASS (9/9 assertions passed)**
- **Target**: Fresh `yejian-desktop.exe` on `--port 18694`, headless Chrome CDP (`deviceScaleFactor: 2`), `ComicInfo.xml` RTL test CBZ (`001.png` 600×900, `002.png` 1600×900 wide spread `DoublePage="true"`, `003.png` 600×900), measured on page 1 (`2 / 3 · 右半`) with HUD visible.
- **Runtime Hygiene**: `console.error = 0`, `pageerror = 0`, HTTP `>= 400 = 0` (**PASS**).

### Measured Pixel Geometry

| Viewport | Check | Measured Values | Verdict |
|---|---|---|---|
| `820×1180` | `splitPill.bottom <= bottombar.top - 4` | `splitPill` (`#reader-split-full-btn`): `top=998, bottom=1034, left=334.79, right=485.21, w=150.42, h=36`; `bottombar` (`#reader-bottombar`): `top=1066, bottom=1166, left=70, right=750, w=680, h=100` (`gap = +32px`) | **PASS** |
| `820×1180` | `clientWidth === innerWidth` & `scrollWidth <= innerWidth + 1` | `clientWidth=820`, `innerWidth=820`, `scrollWidth=820` | **PASS** |
| `375×1180` | `splitPill.bottom <= bottombar.top - 4` | `splitPill` (`#reader-split-full-btn`): `top=916, bottom=952, left=112.29, right=262.71, w=150.42, h=36`; `bottombar` (`#reader-bottombar`): `top=968, bottom=1166, left=8, right=367, w=359, h=198` (`gap = +16px`) | **PASS** |
| `375×1180` | `.reader-book-title` (`width >= 120 && height <= 30`) | `top=11.5, bottom=32.22, left=60, right=191.81, w=131.81, h=20.72` (`"葬送的芙莉莲 Vol.01"`) | **PASS** |
| `375×1180` | `clientWidth === innerWidth` & `scrollWidth <= innerWidth + 1` | `clientWidth=375`, `innerWidth=375`, `scrollWidth=375` | **PASS** |

- **Captured Screenshot**: `.scratch/v701-shots/04-reader-375.png` (79.5 KB)
- **Cleanup**: Spawned `yejian-desktop.exe` and headless Chrome processes terminated; `.scratch/v701-r3/` removed.


