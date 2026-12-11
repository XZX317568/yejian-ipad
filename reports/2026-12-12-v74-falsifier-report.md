# v7.4 UI Polish — Independent Falsifier Report

- **Date:** 2026-12-12 (Asia/Shanghai)
- **Branch:** `work/v6-books-reader` @ HEAD `ec13df7` (`style(v7.3): …`) + uncommitted v7.4 changes
- **Target under test:** real compiled binary `rust-reader/target/debug/yejian-desktop.exe` (mtime `2026-12-12 02:22:39 +0800`, 43,423,232 bytes) serving real `rust-reader/web-ui` — **not** the writer's mock harness `preview/v74-check/`
- **Browser:** Google Chrome `159.0.8154.58` headless=new, raw CDP over target-level WebSocket (custom zero-dependency RFC6455 client), `deviceScaleFactor: 2`
- **Harness:** `node verify.mjs` (Node `v24.22.3`) — zero npm dependencies; full source preserved at `C:\Users\28198\AppData\Local\Temp\yejian-v74-verify\` (`verify.mjs`, `ws.mjs`, `fixtures.mjs`)
- **Verifier independence:** no product source files modified, no commits; diff hash of `rust-reader/web-ui` identical before and after verification (`sha256(git diff)[0:16] = 90c1e50728cddd49`)

---

## Verdict: **PASS** — 113/113 checks green, 0 findings (P0: 0, P1: 0, P2: 0)

All mandatory gates passed against the real backend + real browser: zero `console.error`, zero `pageerror`, zero failed/≥400 HTTP requests across **25 measured UI states** (3 viewports × 8 states + OLED detail), zero horizontal overflow in every state, all touch targets ≥ 44 px, and every v7.4-specific feature verified with exact pixel/token measurements.

---

## 1. Uncommitted files under test (exact record)

`git status --porcelain` (modified set — untracked entries omitted here except note):

```
 M .gitignore
 M rust-reader/web-ui/css/base.css
 M rust-reader/web-ui/css/discover.css
 M rust-reader/web-ui/css/library.css
 M rust-reader/web-ui/css/settings.css
 M rust-reader/web-ui/css/shell.css
 M rust-reader/web-ui/css/tokens.css
 M rust-reader/web-ui/js/views/detail.js
 M rust-reader/web-ui/js/views/discover.js
 M rust-reader/web-ui/js/views/settings.js
 M rust-reader/web-ui/js/views/updates.js
```

`git diff --stat`: 11 files, **+726 / −280**. Product-code diff sha256 prefix `90c1e50728cddd49` — unchanged before/after this verification (proving falsifier read-only behavior). Pre-existing untracked noise (`%SystemDrive%/`, `preview/design-*`, `preview/v74-check/`, `preview/data/library/*.sqlite3-wal`, `reports/2026-12-12-v75-c-end-design-blueprint.md` — appeared mid-run from parallel work) was left untouched and is not part of the verified diff.

## 2. Exact reproduction commands

```bash
# JS syntax gate (29/29 PASS)
cd /d/Documents/aidoku
for f in rust-reader/web-ui/js/*.js rust-reader/web-ui/js/views/*.js; do
  node --check "$f" || exit 1
done

# full falsifier harness (starts real backend + headless Chrome, seeds data, runs matrix)
cd /c/Users/28198/AppData/Local/Temp/yejian-v74-verify
node verify.mjs        # exit code 0 = all 113 checks passed

# backend contract probe used during harness calibration
curl -s -X PUT -H 'X-Yejian-Token: <token>' -H 'Content-Type: application/json' \
  -d '{"night_mode_override":true}' 'http://127.0.0.1:<port>/api/settings/app'
```

Note on data isolation: this machine's sandbox ACL denies directory creation for spawned processes everywhere **except** inside the repo, so the isolated backend data dir was `D:/Documents/aidoku/.scratch/v74-falsifier-data` (freshly created, now deleted) — the same accepted pattern as the v7.3 rounds. `artifacts/` and `preview/data/` were never touched. Harness fixtures/scripts live outside the repo in `%TEMP%\yejian-v74-verify`.

## 3. Test fixtures (real data, no mocks)

- **Book A** `star-flare-vol01.cbz` — `ComicInfo.xml` (Title 星焰航线 第一卷, Writer 森川遥, Penciller 白石敦, Year 2024, Format 单行本, Genre/Tags, `Manga=YesAndRightToLeft`, Summary, `Pages` with 1 `DoublePage` + 2 `Bookmark` entries) + 4 valid PNGs incl. vivid red-orange `600×900` cover and `1600×900` wide spread.
- **Book B** `tide-repair-shop.cbz` — minimal `ComicInfo.xml` (潮汐修理铺 / 陆以宁) + 3 PNGs with vivid teal cover.
- Both imported via real `POST /api/library/import` → HTTP 200, `imported: 2, failed: 0`. Reading progress seeded via real `PUT /api/reader/:id/progress` (A: page 1 @ 0.35 → "50%", B: page 0 → "33%" display) → history timeline populated with 2 rows.
- **2 deterministic offline JS extension sources** (`js:falsifier.alpha.js`, `js:falsifier.beta.js`) imported via real `POST /api/sources/js/import` → both `ecosystem: js_extension`, healthy. Both return the shared title 星环编年史 plus one unique title each. Real `POST /api/sources/search/global` → `dedup_groups: 3`, `duplicate_group_count: 1` — powers the Discover dedup UI for real.

## 4. Results matrix — horizontal overflow & runtime hygiene (25 states)

`overflow = documentElement.scrollWidth − clientWidth` (limit ≤ 1 px); errors = `console.error` + `pageerror`; http = `Network.loadingFailed` + responses with status ≥ 400.

| State (theme warm_paper unless noted) | Viewport | scrollW/clientW | overflow | console.err | pageerror | failed/≥400 HTTP | Result |
|---|---|---|---|---|---|---|---|
| library | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |
| detail | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |
| discover (dedup results) | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |
| discover + Network Center modal | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |
| updates | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |
| updates → history tab | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |
| settings | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |
| reader (RTL wide spread, page 2/4) | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |
| library | 1180×820 | 1180/1180 | 0 | 0 | 0 | 0 | PASS |
| detail | 1180×820 | 1180/1180 | 0 | 0 | 0 | 0 | PASS |
| discover | 1180×820 | 1180/1180 | 0 | 0 | 0 | 0 | PASS |
| discover + Network Center modal | 1180×820 | 1180/1180 | 0 | 0 | 0 | 0 | PASS |
| updates | 1180×820 | 1180/1180 | 0 | 0 | 0 | 0 | PASS |
| updates → history tab | 1180×820 | 1180/1180 | 0 | 0 | 0 | 0 | PASS |
| settings | 1180×820 | 1180/1180 | 0 | 0 | 0 | 0 | PASS |
| reader | 1180×820 | 1180/1180 | 0 | 0 | 0 | 0 | PASS |
| library | 375×1180 | 375/375 | 0 | 0 | 0 | 0 | PASS |
| detail | 375×1180 | 375/375 | 0 | 0 | 0 | 0 | PASS |
| discover | 375×1180 | 375/375 | 0 | 0 | 0 | 0 | PASS |
| discover + Network Center modal | 375×1180 | 375/375 | 0 | 0 | 0 | 0 | PASS |
| updates | 375×1180 | 375/375 | 0 | 0 | 0 | 0 | PASS |
| updates → history tab | 375×1180 | 375/375 | 0 | 0 | 0 | 0 | PASS |
| settings | 375×1180 | 375/375 | 0 | 0 | 0 | 0 | PASS |
| reader | 375×1180 | 375/375 | 0 | 0 | 0 | 0 | PASS |
| detail (theme **oled_black**) | 820×1180 | 820/820 | 0 | 0 | 0 | 0 | PASS |

An independent per-element outlier scan (every visible element's bounding box vs. viewport, excluding elements clipped by `overflow:hidden` ancestors or inside horizontally scrollable containers) found **0 offenders in all 25 states** — i.e., the blurred `.detail-hero-ambient` / `.hero-resume-ambient` washes and off-canvas split-reader halves are correctly clipped and do not bleed visibly or affect layout.

## 5. Touch-target audit (visible elements, threshold 44 px)

| Selector / scope | Viewport | count | min height | Result |
|---|---|---|---|---|
| `.btn-primary` in library | 820×1180 | 2 | 44.0 px | PASS |
| `#bottom-nav .bottom-nav-item` (portrait/narrow shell) | 820×1180 | 5 | 50.0 px | PASS |
| `.detail-actions .btn` (all 6 detail actions) | 820×1180 | 6 | 44.0 px | PASS |
| `.detail-read-cta` primary CTA | 820×1180 | 1 | 44.0 px | PASS |
| `.eco-tab` ecosystem tabs (discover) | 820×1180 | 5 | 44.0 px | PASS |
| `.net-tab-btn` Network Center tabs (incl. 44.0 px measured height) | all 3 viewports | 3 | 44.0 px | PASS |

Notes: at 1180×820 the shell correctly switches to the sidebar (`#sidebar-nav` items visible = 4, bottom nav hidden = 0); at 375×1180 the bottom pill nav is present (5 items). Landscape/narrow share the same component styles (min-height rules are not width-dependent) and every measured instance in every viewport was ≥ 44 px.

## 6. v7.4-specific verifications

| # | v7.4 feature | Exact measurement | Result |
|---|---|---|---|
| 1 | `.detail-hero-card` + `.detail-hero-ambient` present and visibly tinted | 1 hero card, 1 ambient layer, `detail-view has-cover-accent` class applied after 32×32 canvas sampling of the red-orange cover; screenshot `02` shows the warm pink wash on warm_paper, `03` shows the deep maroon wash on OLED | PASS |
| 2 | `.comicinfo-meta-item` grid | 6 visible items (系列/编剧/作画/年份/装帧/推荐方向) + summary + 5 genre chips + TOC entries (序章·信标·P3, 转折·坠落轨道·P4) + "含 1 处标注跨页" badge, all fed by real `GET /api/reader/:id/comicinfo` (`available: true`, `writer: 森川遥`, `inferred_direction: rtl`, `toc_bookmarks: 2`) | PASS |
| 3 | `.settings-group-body` | 6/6 settings groups render the v7.4 body wrapper | PASS |
| 4 | `.theme-swatch-preview` | 4/4 swatches include the preview element; OLED swatch preview computed bg `rgb(19, 19, 22)` = **`#131316`** (token parity inside the swatch itself); screenshots show miniature text-line mock rendering inside each swatch | PASS |
| 5 | Network Center first tab no-wrap | computed `white-space: nowrap`; label span「聚合选优与测速」renders as exactly one line: span height 18.5 px == line-height 18.5 px at all 3 viewports; span width 87.5 px within button width (127.33 px @820/1180, 105.66 px @375) — no truncation/clipping; full-width sheet at 375×1180 with 0 panel outliers | PASS |
| 6 | OLED token parity | `[data-theme="oled_black"]`: `--bg` = `#000000`, `--bg-secondary` = `#131316`, computed `body` background `rgb(0, 0, 0)` | PASS |
| 7 | night-override token parity | `[data-theme="warm_paper"][data-night-override="1"]`: `--bg` = `#000000`, `--bg-secondary` = `#131316`, computed `body` `rgb(0, 0, 0)` — identical to OLED; `data-theme` correctly stays `warm_paper` (override does not clobber the day theme, E22 regression-guard intact) | PASS |
| 8 | `#settings-search-input` live filter | query「无痕」→ visible groups 1/6 with empty-state hidden; gibberish「zzzqxxnope」→ 0 visible groups + empty-state shown; clearing restores 6/6; zero console/page errors during filtering | PASS |

## 7. Reader verification details (real page streaming)

- Opened 星焰航线 第一卷 from detail primary CTA at all 3 viewports; resumed correctly at **page 2/4 · 右半** (RTL split of the `1600×900` wide spread, honoring the `DoublePage` ComicInfo hint); page image streamed over real HTTP (`/api/reader/page/...`) with `imgsLoaded = 1` and zero network failures.
- `#reader-bottombar` heights: **100 px** @820×1180, **150 px** @1180×820 (roomy landscape layout), **96 px** @375×1180 — the narrow-viewport v7.3 regression fix (≤ 125 px) still holds, and `scrollWidth == clientWidth` in all three.

## 8. Findings

**P0: 0 · P1: 0 · P2: 0** — no defects found in the uncommitted v7.4 diff.

Non-defect observations (informational only, not scored as findings):

1. **Harness calibration note (not a product bug):** `PUT /api/settings/app` only accepts the contract field `night_mode_override`; the frontend correctly translates its internal `night_override` into that field (`js/state.js` line ~125). Raw API callers using `night_override` are silently ignored — consistent with API_CONTRACT, but worth knowing for future test authors.
2. **Repo hygiene (pre-existing, unrelated to v7.4):** untracked `%SystemDrive%/` directory at repo root and stray WAL files under `preview/data/library/` predate this verification and remain untouched.
3. **Environment constraint:** the sandbox ACL on this machine blocks process-created directories outside the repo, which is why the isolated backend data dir lived at `.scratch/v74-falsifier-data` (deleted after the run) instead of `%TEMP%`.

## 9. Artifacts

Real-backend @2x screenshots (1640×2360 px PNG) — kept for lead visual inspection:

- `D:/Documents/aidoku/preview/v74-real-shots/01-library-820-paper.png` (211,831 B)
- `D:/Documents/aidoku/preview/v74-real-shots/02-detail-820-paper.png` (383,882 B)
- `D:/Documents/aidoku/preview/v74-real-shots/03-detail-820-oled.png` (370,876 B)
- `D:/Documents/aidoku/preview/v74-real-shots/04-discover-820-paper.png` (331,194 B)
- `D:/Documents/aidoku/preview/v74-real-shots/05-updates-820-paper.png` (158,223 B)
- `D:/Documents/aidoku/preview/v74-real-shots/06-settings-820-paper.png` (416,605 B)

Machine-readable metrics: `C:\Users\28198\AppData\Local\Temp\yejian-v74-verify\run\metrics.json` (all 113 checks with evidence, 25 state measurements, browser facts).

## 10. Process & data cleanup confirmation

- `yejian-desktop.exe` processes after run: **0** (including manual probe instances — all killed)
- Headless Chrome processes using the harness profile: **0**
- Harness node process exited cleanly (exit code 0)
- Isolated data dir `D:/Documents/aidoku/.scratch/v74-falsifier-data` deleted after verification; `.scratch/probe*` leftovers removed
- App settings inside the test library restored to baseline (`warm_paper`, `night_mode_override: false`) before teardown
- `artifacts/` and `preview/data/` never touched; zero modifications to `rust-reader/**`; zero commits
