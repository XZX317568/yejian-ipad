# YeJian v7.0 Independent Falsifier Report

- **Date**: 2026-12-11
- **Role**: Independent Falsifier (`AGENTS.md` Rule 5)
- **Workspace**: `D:\Documents\aidoku`
- **Verdict**: **PASS** (0 P0, 0 P1, 2 minor P2 observations)

---

## 1. Verification Commands & Exit Codes

| Step | Command | Exit Code | Result |
|---|---|---:|---|
| 1a. JS Syntax Check | `for f in rust-reader/web-ui/js/*.js rust-reader/web-ui/js/views/*.js; do node --check "$f" \|\| exit 1; done` | `0` | `JS_OK=28` (28/28 files valid) |
| 1b. Rust Workspace Tests | `cd rust-reader && cargo test --offline -j 1 -p yejian-core -p yejian-sources -p yejian-translator -p yejian-server -- --test-threads=1` | `0` | **197 passed, 0 failed, 3 ignored** (details below) |
| 2. Live E2E Backend + Headless Chrome CDP | `node .scratch/falsifier-v70/run-e2e.mjs` (isolated `yejian-desktop.exe` on `:18691` + inline mock OPDS 1.2/PSE server + Chrome CDP on `:19291`) | `0` | **41 passed, 0 failed** (0 console errors, 0 runtime exceptions, 0 HTTP ≥ 400) |

### Rust Test Breakdown
- `yejian-core`: 10 (lib) + 37 (`library`) + 6 (`reading_v3`) + 6 (`relocation`) = **59 passed**
- `yejian-server`: 2 (lib) + 0 (`yejian-desktop`) + 15 (`server_api`) = **17 passed**
- `yejian-sources`: 57 (lib) + 5 (`browser_fixture`, 1 ignored) + 1 (`canvas_abi`, 1 ignored) + 0 (`live_repository`, 1 ignored) + 6 (`process_page_image`) + 8 (`unified_ecosystems`) = **77 passed, 3 ignored**
- `yejian-translator`: 30 (lib) + 13 (`translator_integration`) = **43 passed**
- Doc-tests (`yejian-sources`): **1 passed**
- **Total**: **197 passed, 0 failed, 3 ignored**

---

## 2. E2E Check Matrix (Live Server + Real Headless Chrome CDP)

### 2.1 Fixtures & Server Boot
| Check | Status | Evidence |
|---|---|---|
| Valid uncompressed `.cbz` fixture (`ComicInfo.xml` + `001.png` 600×900 + `002.png` 1600×900 wide spread + `003.png` 600×900) | PASS | `46353` bytes |
| Inline mock OPDS 1.2 + OPDS-PSE server (`pse:count="2"`, `/cover.png`, `/pages/{pageNumber}`) | PASS | Listening on `127.0.0.1:62589/opds` |
| `yejian-desktop.exe --data-dir ... --port 18691 --no-open` + `GET /api/health` | PASS | `ok: true`, `incognito: false`, `safe_recovery_ok: true` |

### 2.2 Backend API Probes (`X-Yejian-Token`)
| Check | Status | Evidence |
|---|---|---|
| `POST /api/library/import` (`{ path }`) | PASS | `200`, `failed: []`, imported 1 book (`has_cover: true`) |
| `GET /api/reader/:bookId/comicinfo` | PASS | `200`, `available: true`, `inferred_direction: "rtl"`, `double_page_indices` includes `1`, `toc_bookmarks.length >= 1` (`Ch.1 Spread`) |
| Incognito ON blocks progress persistence | PASS | `POST /api/system/incognito {incognito:true}` -> `GET /api/health` has `incognito:true` -> `PUT /progress {page:2}` returns `recorded:false, incognito:true` -> `GET /api/library/:bookId` remains `current_page: 0` |
| Incognito OFF resumes progress persistence | PASS | `POST /api/system/incognito {incognito:false}` -> `PUT /progress {page:1}` returns `recorded:true` -> `GET /api/library/:bookId` updates to `current_page: 1` |
| `POST /api/sources/opds/servers` | PASS | `200`, created `opds_d1db25a3` |
| `POST /api/sources/opds/servers/:id/test` | PASS | `200`, `ok: true`, `catalog_title: "Mock OPDS Catalog"`, `entry_count: 1` |
| `GET /api/sources` lists `opds:<id>` | PASS | `id: "opds:opds_d1db25a3"`, `ecosystem: "opds_server"`, `health: "healthy"` |
| `POST /api/sources/opds:<id>/browse` | PASS | `200`, 1 entry (`Mock OPDS Volume`) |
| `GET /api/sources/opds:<id>/chapters?key=...` | PASS | `200`, 1 chapter (`Mock OPDS Volume`, `opds_b64:...`) |
| `GET /api/sources/opds:<id>/pages?manga_key=...&chapter_key=...` | PASS | `200`, returned **2** PSE pages |

### 2.3 Real Browser UI & Multi-Viewport Checks (`820×1180`, `1180×820`, `375×1180`)
| View / Feature | Status | Evidence |
|---|---|---|
| **Library**: imported CBZ visible | PASS | Rendered in library grid & continue-reading hero |
| **Library**: Moments Gallery modal (`[data-action="open-moments-gallery"]`) | PASS | Opens `.moments-modal-panel` and closes cleanly via `[data-modal-close]` |
| **Updates**: `追更动态` & `阅读历史` (`[data-tab="history"]`) | PASS | Both tabs render & switch cleanly |
| **Discover**: 4th `OPDS / Komga` tab (`[data-eco-tab="opds_server"]`) | PASS | Present alongside `全部源`, `Aidoku (.aix)`, `Mihon (Suwayomi)`, `JS 扩展源` and activates |
| **Discover**: Saved Search save & chip | PASS | Searching `Frieren` -> `[data-action="save-search-query"]` renders `.saved-search-chip[data-run-saved-search="Frieren"]` |
| **Discover**: Onboarding Guide modal (`[data-action="open-onboarding-guide"]`) | PASS | Opens and closes cleanly |
| **Discover**: Manage Sources OPDS section (`#opds-url`) | PASS | `#opds-url` input present in Manage Sources modal |
| **Settings**: `#settings-search-input` (`"无痕"`) + `#set-incognito-toggle` + `#incognito-banner` | PASS | Search hides 5 unrelated sections, keeps `#set-incognito-toggle` visible; toggle ON shows `#incognito-banner`, toggle OFF hides it |
| **Detail**: `#detail-comicinfo-card` & `.detail-view.has-cover-accent` | PASS | Renders `ComicInfo.xml 元数据档案`, `含 1 处标注跨页`, `系列：Frieren`, `编剧：Yamada`, `装帧：Tankobon`, `推荐方向：日漫从右向左`, `Ch.1 Spread · P2`; `.detail-view.has-cover-accent` applied |
| **Reader**: Wide spread split pill (page 1 = 1600×900 at `820×1180` portrait) | PASS | `.reader-split-pill` (`右半跨页 · 看完整跨页`) visible; clicking `#reader-split-full-btn` transitions to `#reader-split-resume-btn` |
| **Reader**: `Aa` popover (`[data-rd="aa"]`) | PASS | All 7 controls (`#aa-ambient-chk`, `#aa-sharpen`, `#aa-splitwide-chk`, `#aa-gutter-seg`, `#aa-hidehud-chk`, `#aa-instanttap-chk`, `#aa-optical-preset-seg`) present & interactive without errors |
| **Reader**: Translation pill (`#reader-tr-pill-host`) | PASS | 4 mode buttons (`original/原图`, `translated/译文`, `bilingual/双语`, `study/划词`) + 1 region translate button (`框选补译`) |
| **Reader**: Translate Drawer (`[data-rd="tr-drawer"]`) | PASS | `#tr-sfx-mode-seg` & `#tr-font-scale-seg` present; clicking `#tr-prefetch-chapter` renders `#tr-cost-confirm-card`; closes cleanly |
| **Reader**: Auto-read & Sleep Timer (`[data-rd="autoread"]`) | PASS | `[data-ar="sleep"]` appears (`定时`), click updates label to `10分`, pause removes `#reader-autoread-bar` |
| **Reader**: Scrubber preview & ticks | PASS | Both `.scrubber-thumb-preview` and `.scrubber-ticks` present |
| **Zero Horizontal Overflow** (`scrollWidth <= innerWidth + 1`) across all 3 viewports (`820×1180`, `1180×820`, `375×1180`) | PASS | Verified on Library (`820/820, 1165/1180, 375/375`), Updates 追更 (`820/820, 1180/1180, 375/375`), Updates 历史 (`820/820, 1180/1180, 375/375`), Discover (`820/820, 1180/1180, 375/375`), Settings (`805/820, 1165/1180, 375/375`), Detail (`805/820, 1165/1180, 375/375`), Reader (`805/820, 1165/1180, 375/375`) |
| **Runtime / Console / Network Hygiene** | PASS | `0` `console.error`, `0` uncaught exceptions, `0` HTTP `>= 400` responses |

---

## 3. Findings (P0 / P1 / P2)

- **P0 (Blocker)**: None.
- **P1 (Functional Defect)**: None.
- **P2-1 (Minor API ergonomics)**: `GET /api/sources/:id/chapters` requires query parameter `key=` (returning `400 missing_key` if `manga_key=` is passed), whereas `GET /api/sources/:id/pages` requires `manga_key=` and `chapter_key=`. The Web UI uses the correct parameter for each route (0 HTTP errors observed), though accepting `manga_key` as a fallback alias on `/chapters` would make the REST contract more uniform.
- **P2-2 (Minor UX polish)**: Local CBZ import (`POST /api/library/import`) sets initial library `title` from the archive filename (`frieren-falsifier`) with empty `author`, while `ComicInfo.xml` fields (`Title`, `Series`, `Writer`) are surfaced on demand via `GET /api/reader/:bookId/comicinfo` and `#detail-comicinfo-card`. Pre-filling `title`/`author` from `ComicInfo.xml` on import is a worthwhile future enhancement.

---

## 4. Final Verdict

**PASS** — All 28 JS files pass syntax verification, all 197 executed Rust workspace tests pass (`0` failures), and all 41 live E2E backend + headless Chrome CDP checks pass across `820×1180`, `1180×820`, and `375×1180` viewports with zero console errors, zero runtime exceptions, zero HTTP ≥ 400 responses, and zero horizontal overflow.
