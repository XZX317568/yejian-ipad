# v7.1.1 Independent Falsifier Report

- **Date**: 2026-12-12
- **Role**: Independent Falsifier (black-box, zero source-file reads)
- **Overall Verdict**: **FAIL** (41 passed, 1 failed — 6 unhandled `pageerror` exceptions in `js/views/reader.js:1389:51`)

---

## Executive Summary

| Criterion | Verdict | Key Evidence |
| --- | --- | --- |
| 1. JS syntax (`node --check` on all 29 JS files) | **PASS** | `checked=29 ok=29 failed=0` |
| 2. 3 Mock OPDS 1.2 + PSE servers (`s1`, `s2`, `s3`, 250ms `/opds` delay, 2 PNG PSE pages) + boot & register on port `18697` | **PASS** | `POST /api/sources/opds/servers` returned `200 {"ok":true}` for `s1`, `s2`, `s3` |
| 3. Test 1 — Concurrent Benchmark (`POST /api/sources/network/benchmark`) | **PASS** | `ok=true`, `results.length=3`, all 3 `ok=true`, total wall time **`278ms`** (`< 650ms`, proving parallel execution vs. `>= 750ms` sequential; prior runs: `271ms`, `259ms`) |
| 4. Test 2a — Network Center proxy preset (`Clash 本地\|http://127.0.0.1:7890`) across all 3 viewports | **PASS** | `#net-proxy-name === "Clash 本地"` and `#net-proxy-url === "http://127.0.0.1:7890"` on `820×1180`, `1180×820`, `375×1180` |
| 5. Test 2b — Search `"Frieren"` → `[data-dedup-open-best="0"]` → `#online-read-first` → Reader bottombar `[data-rd="switch-source"]`（「换源」） | **PASS** | Visible (`opacity: 1`, `75×44px`) in `.reader-bottombar` on all 3 viewports |
| 6. Test 2c — Click `[data-rd="switch-source"]` → `"换源续读"` modal with `[data-reader-pick-src="0"]` → Reader reloads onto backup source (`opds:s2`) with `.reader-page-img` `naturalWidth > 0` | **PASS** | Switched from `opds:s1` to `opds:s2`, `.reader-page-img` loaded at `160×240` (`complete: true, naturalWidth: 160`) on all 3 viewports |
| 7. Test 2d — No horizontal overflow (`scrollWidth <= innerWidth + 1`) across all 3 viewports & stages | **PASS** | Exact match (`820/820`, `1180/1180`, `375/375`) across all 21 viewport/stage checks |
| 8. Test 2e — Zero `console.error` & Zero HTTP `>= 400` | **PASS** | `consoleErrors=[]`, `httpErrors=[]` |
| 9. Test 2f — Zero `pageerror` (`Runtime.exceptionThrown`) | **FAIL** | **6 unhandled promise rejections**: `ReferenceError: page is not defined` at `js/views/reader.js:1389:51` inside `renderPagedStage` (fires on both initial Reader entry and after source switch across all 3 viewports) |

---

## Detailed Verification Results (42 Checks)

| # | Status | Check | Evidence / Detail |
| --- | --- | --- | --- |
| 1 | **PASS** | Step 1: `node --check` on all 29 JS files | `checked=29 ok=29 failed=0` |
| 2 | **PASS** | Boot `yejian-desktop.exe` | `port=18697 pid=8720` |
| 3 | **PASS** | Register OPDS `s1` | `endpoint=/api/sources/opds/servers status=200 ok=true base_url=http://127.0.0.1:49672` |
| 4 | **PASS** | Register OPDS `s2` | `endpoint=/api/sources/opds/servers status=200 ok=true base_url=http://127.0.0.1:49673` |
| 5 | **PASS** | Register OPDS `s3` | `endpoint=/api/sources/opds/servers status=200 ok=true base_url=http://127.0.0.1:49674` |
| 6 | **PASS** | Test 1: Concurrent Benchmark (`< 650ms` wall time for 3×250ms servers) | `status=200 ok=true results.length=3 allOk=true wallMs=278 rootHits=[s1:1, s2:1, s3:1]` |
| 7 | **PASS** | No horizontal overflow `[820x1180 / Discover base]` | `scrollWidth=820 innerWidth=820 bodyScrollWidth=820` |
| 8 | **PASS** | No horizontal overflow `[820x1180 / Network Center routing tab]` | `scrollWidth=820 innerWidth=820 bodyScrollWidth=820` |
| 9 | **PASS** | Proxy preset fills `Clash 本地` `[820x1180]` | `nameVal="Clash 本地" urlVal="http://127.0.0.1:7890"` |
| 10 | **PASS** | No horizontal overflow `[820x1180 / Global search results]` | `scrollWidth=820 innerWidth=820 bodyScrollWidth=820` |
| 11 | **PASS** | No horizontal overflow `[820x1180 / Online manga modal]` | `scrollWidth=820 innerWidth=820 bodyScrollWidth=820` |
| 12 | **PASS** | No horizontal overflow `[820x1180 / Reader initial load]` | `scrollWidth=820 innerWidth=820 bodyScrollWidth=820` |
| 13 | **PASS** | Reader bottombar shows `[data-rd="switch-source"]` (`换源`) `[820x1180]` | `exists=true isVisible=true text="换源" rect=510,1113,75x44 opacity=1` |
| 14 | **PASS** | No horizontal overflow `[820x1180 / Reader switch-source modal]` | `scrollWidth=820 innerWidth=820 bodyScrollWidth=820` |
| 15 | **PASS** | Switch-source modal (`换源续读`) opens with `[data-reader-pick-src="0"]` `[820x1180]` | `hasTitle=true hasPick0=true picks=[opds:s2, opds:s3]` |
| 16 | **PASS** | No horizontal overflow `[820x1180 / Reader after switch-source]` | `scrollWidth=820 innerWidth=820 bodyScrollWidth=820` |
| 17 | **PASS** | Reader reloads onto backup source with `.reader-page-img` `naturalWidth > 0` `[820x1180]` | `allLoaded=true srcChanged=true opds:s1 -> opds:s2 naturalWidth=160` |
| 18 | **PASS** | No horizontal overflow `[1180x820 / Discover base]` | `scrollWidth=1180 innerWidth=1180 bodyScrollWidth=1180` |
| 19 | **PASS** | No horizontal overflow `[1180x820 / Network Center routing tab]` | `scrollWidth=1180 innerWidth=1180 bodyScrollWidth=1180` |
| 20 | **PASS** | Proxy preset fills `Clash 本地` `[1180x820]` | `nameVal="Clash 本地" urlVal="http://127.0.0.1:7890"` |
| 21 | **PASS** | No horizontal overflow `[1180x820 / Global search results]` | `scrollWidth=1180 innerWidth=1180 bodyScrollWidth=1180` |
| 22 | **PASS** | No horizontal overflow `[1180x820 / Online manga modal]` | `scrollWidth=1180 innerWidth=1180 bodyScrollWidth=1180` |
| 23 | **PASS** | No horizontal overflow `[1180x820 / Reader initial load]` | `scrollWidth=1180 innerWidth=1180 bodyScrollWidth=1180` |
| 24 | **PASS** | Reader bottombar shows `[data-rd="switch-source"]` (`换源`) `[1180x820]` | `exists=true isVisible=true text="换源" rect=690,753,75x44 opacity=1` |
| 25 | **PASS** | No horizontal overflow `[1180x820 / Reader switch-source modal]` | `scrollWidth=1180 innerWidth=1180 bodyScrollWidth=1180` |
| 26 | **PASS** | Switch-source modal (`换源续读`) opens with `[data-reader-pick-src="0"]` `[1180x820]` | `hasTitle=true hasPick0=true picks=[opds:s2, opds:s3]` |
| 27 | **PASS** | No horizontal overflow `[1180x820 / Reader after switch-source]` | `scrollWidth=1180 innerWidth=1180 bodyScrollWidth=1180` |
| 28 | **PASS** | Reader reloads onto backup source with `.reader-page-img` `naturalWidth > 0` `[1180x820]` | `allLoaded=true srcChanged=true opds:s1 -> opds:s2 naturalWidth=160` |
| 29 | **PASS** | No horizontal overflow `[375x1180 / Discover base]` | `scrollWidth=375 innerWidth=375 bodyScrollWidth=375` |
| 30 | **PASS** | No horizontal overflow `[375x1180 / Network Center routing tab]` | `scrollWidth=375 innerWidth=375 bodyScrollWidth=375` |
| 31 | **PASS** | Proxy preset fills `Clash 本地` `[375x1180]` | `nameVal="Clash 本地" urlVal="http://127.0.0.1:7890"` |
| 32 | **PASS** | No horizontal overflow `[375x1180 / Global search results]` | `scrollWidth=375 innerWidth=375 bodyScrollWidth=375` |
| 33 | **PASS** | No horizontal overflow `[375x1180 / Online manga modal]` | `scrollWidth=375 innerWidth=375 bodyScrollWidth=375` |
| 34 | **PASS** | No horizontal overflow `[375x1180 / Reader initial load]` | `scrollWidth=375 innerWidth=375 bodyScrollWidth=375` |
| 35 | **PASS** | Reader bottombar shows `[data-rd="switch-source"]` (`换源`) `[375x1180]` | `exists=true isVisible=true text="换源" rect=194,1063,75x44 opacity=1` |
| 36 | **PASS** | No horizontal overflow `[375x1180 / Reader switch-source modal]` | `scrollWidth=375 innerWidth=375 bodyScrollWidth=375` |
| 37 | **PASS** | Switch-source modal (`换源续读`) opens with `[data-reader-pick-src="0"]` `[375x1180]` | `hasTitle=true hasPick0=true picks=[opds:s2, opds:s3]` |
| 38 | **PASS** | No horizontal overflow `[375x1180 / Reader after switch-source]` | `scrollWidth=375 innerWidth=375 bodyScrollWidth=375` |
| 39 | **PASS** | Reader reloads onto backup source with `.reader-page-img` `naturalWidth > 0` `[375x1180]` | `allLoaded=true srcChanged=true opds:s1 -> opds:s2 naturalWidth=160` |
| 40 | **PASS** | Zero `console.error` across all 3 viewports | `[]` |
| 41 | **FAIL** | Zero `pageerror` across all 3 viewports | 6 unhandled promise rejections (`ReferenceError: page is not defined` at `js/views/reader.js:1389:51`) |
| 42 | **PASS** | Zero HTTP `>= 400` across all 3 viewports | `[]` |

---

## Failure Detail

### Unhandled Promise Rejection (`pageerror`) in `js/views/reader.js:1389:51`

Fired **6 times** (every time `openReader` renders paged stage — both `enter-reader` and `pick-backup-src` across `820x1180`, `1180x820`, and `375x1180`):

```text
Uncaught (in promise) ReferenceError: page is not defined
    at http://127.0.0.1:18697/js/views/reader.js:1389:51
    at NodeList.forEach (<anonymous>)
    at renderPagedStage (http://127.0.0.1:18697/js/views/reader.js:1344:46)
    at renderStage (http://127.0.0.1:18697/js/views/reader.js:1250:5)
    at openReader (http://127.0.0.1:18697/js/views/reader.js:519:3)
```

Stages where the exception fired:
1. `820x1180:enter-reader`
2. `820x1180:pick-backup-src`
3. `1180x820:enter-reader`
4. `1180x820:pick-backup-src`
5. `375x1180:enter-reader`
6. `375x1180:pick-backup-src`

**Action required**: Fix the undefined `page` variable reference inside the `NodeList.forEach` callback in `renderPagedStage` (`rust-reader/web-ui/js/views/reader.js:1389:51`), then re-run the falsifier suite to confirm `0` `pageerror`.

---

## Cleanup Verification

- Spawned `yejian-desktop.exe` and headless Chrome terminated (`NO_STRAY_YEJIAN`).
- Removed `.scratch/v711-run/` and `.scratch/tmp/`.

---

## Round 2 Re-Verification

- **Date**: 2026-12-12
- **Role**: Independent Falsifier (black-box, zero source-file reads)
- **Target**: `rust-reader/web-ui/js/views/reader.js` fix re-verification on port `18698`
- **Overall Verdict**: **PASS** (**42 / 42 passed**, **0 failed**)

### Summary Table

| Criterion | Verdict | Exact Evidence |
| --- | --- | --- |
| 1. `node --check rust-reader/web-ui/js/views/reader.js` | **PASS** | Exit code `0` (`Node v24.22.3`) |
| 2. Boot `yejian-desktop.exe` (`--port 18698`) + register 3 mock OPDS 1.2 + PSE servers (`s1`, `s2`, `s3`, `250ms` `/opds` delay, 2 PNG PSE pages) | **PASS** | `pid=32616`; `POST /api/sources/opds/servers` returned `200 {"ok":true}` for `s1`, `s2`, `s3` |
| 3. Concurrent `POST /api/sources/network/benchmark` (`< 650ms`, all 3 `ok: true`) | **PASS** | `status=200`, `ok=true`, `results.length=3`, `allOk=true`, wall time **`287ms`** (`< 650ms`), `rootHits=[s1:1, s2:1, s3:1]` |
| 4. Proxy preset `[data-proxy-preset="Clash 本地\|http://127.0.0.1:7890"]` across `820×1180`, `1180×820`, `375×1180` | **PASS** | `#net-proxy-name === "Clash 本地"`, `#net-proxy-url === "http://127.0.0.1:7890"` on all 3 viewports |
| 5. Global search `"Frieren"` → `[data-dedup-open-best="0"]` → `#online-read-first` → Reader `[data-rd="switch-source"]` | **PASS** | Visible (`text="换源"`, `opacity=1`, `75×44px`) on `820×1180` (`510,1113`), `1180×820` (`797,703`), `375×1180` (`194,1063`) |
| 6. Switch source via `[data-reader-pick-src="0"]` → backup pages load (`naturalWidth > 0`) | **PASS** | Modal `换源续读` opened with `[data-reader-pick-src="0"]`; switched `opds:s2 -> opds:s3`, `allLoaded=true`, `srcChanged=true`, `.reader-page-img` `naturalWidth=160` (`160×240`) on all 3 viewports |
| 7. Zero `pageerror` (`Runtime.exceptionThrown`) | **PASS** | **`0`** (`[]`) — Round 1 `ReferenceError: page is not defined` in `reader.js` is resolved |
| 8. Zero `console.error` | **PASS** | **`0`** (`[]`) |
| 9. Zero HTTP `>= 400` | **PASS** | **`0`** (`[]`) |
| 10. Zero horizontal overflow (`scrollWidth <= innerWidth + 1`) | **PASS** | **`0`** overflows across all 21 viewport/stage checks (`820/820`, `1180/1180`, `375/375`) |

### Round 2 Cleanup

- Spawned `yejian-desktop.exe` and headless Chrome terminated (`NO_STRAY_YEJIAN`).
- Removed `.scratch/v711-r2/` and `.scratch/tmp/`.
