# v71 Independent Falsifier Report

- **Date**: 2026-12-12
- **Role**: Independent Falsifier (`AGENTS.md` Rule 5)
- **Overall Verdict**: **FAIL** (51 passed, 4 failed in live E2E + CDP suite; Step 1 static/unit suite PASSED)

---

## Step 1: JS Syntax + Serialized Offline Rust Tests

| Check | Verdict | Evidence |
| --- | --- | --- |
| `node --check` on all JS files (`js/*.js`, `js/views/*.js`) | **PASS** | `JS_OK=29` |
| `yejian-core` offline tests | **PASS** | 60 passed, 0 failed (11 + 37 + 6 + 6) |
| `yejian-server` offline tests | **PASS** | 17 passed, 0 failed (2 + 15) |
| `yejian-sources` offline tests | **PASS** | 82 passed, 0 failed, 3 ignored (61 + 5 + 1 + 6 + 8 + 1 doctest) |
| `yejian-translator` offline tests | **PASS** | 43 passed, 0 failed (30 + 13) |
| **Total Cargo Test** | **PASS** | **202 passed, 0 failed, 3 ignored** |

---

## Step 2: Live Full-Stack E2E + Headless Chrome CDP Results

| # | Status | Check | Evidence / Detail |
| --- | --- | --- | --- |
| 1 | **PASS** | Server boot & health ready | `port=18695` |
| 2 | **PASS** | Register OPDS A (alpha) | `status=200 body={"ok":true,"server":{"api_key_masked":"","base_url":"http://127.0.0.1:60793","enabled":true,"has_auth":false,"id":"alpha","name":"Source Alpha Fast","password_masked":"","username":null}}` |
| 3 | **PASS** | Register OPDS B (beta) | `status=200 body={"ok":true,"server":{"api_key_masked":"","base_url":"http://127.0.0.1:60794","enabled":true,"has_auth":false,"id":"beta","name":"Source Beta Backup","password_masked":"","username":null}}` |
| 4 | **PASS** | GET /api/sources/network default_mode & runtime | `status=200 default_mode=auto_fallback runtime_keys=auto_failed_total,auto_solved_total,cleared_hosts,learned_proxy_hosts,source_telemetry` |
| 5 | **PASS** | PUT /api/sources/network masks password & does not leak secret | `status=200 p1={"enabled":true,"has_auth":true,"id":"p1","name":"Local Mock","password_masked":"secr••••_999","url":"http://127.0.0.1:60795","username":"u"} leaked=false` |
| 6 | **PASS** | E06 password preservation on masked re-PUT | `status=200 p1={"enabled":true,"has_auth":true,"id":"p1","name":"Local Mock","password_masked":"secr••••_999","url":"http://127.0.0.1:60795","username":"u"}` |
| 7 | **PASS** | POST /api/sources/network/test-proxy | `status=200 body={"latency_ms":8,"ok":true,"probe_url":"http://127.0.0.1:60793","proxy_id":"p1","status":200} proxyHits=1` |
| 8 | **PASS** | POST /api/sources/network/test-cf-solver | `status=200 body={"latency_ms":1,"message":"FlareSolverr is ready!","ok":true,"status":200,"version":"3.3.21"} flareHits=1` |
| 9 | **PASS** | POST /api/sources/network/benchmark | `status=200 count=2 alpha={"ecosystem":"opds_server","health":"healthy","latency_ms":3,"listings_count":1,"name":"Source Alpha Fast","ok":true,"route_used":"direct","source_id":"opds:alpha"} beta={"ecosystem":"opds_server","health":"healthy","latency_ms":2,"lis` |
| 10 | **PASS** | POST /api/sources/search/global dedup & auto-rank alpha best | `status=200 full={"dedup_groups":[{"best_reasons":["状态正常","1ms","稳定 100%","自建直连"],"best_score":100,"best_source_id":"opds:alpha","best_source_name":"Source Alpha Fast","canonical_title":"Frieren Vol.1","cover_url":"http://127.0.0.1:60793/cover.png","is_duplicat` |
| 11 | **PASS** | PUT /api/sources/network pin opds:beta=30 | `status=200 body={"config":{"auto_fallback_timeout_ms":4500,"cf_solver":{"auto_failover_on_cf":true,"enabled":true,"max_auto_retries":1,"solver_url":"http://127.0.0.1:60796/v1","timeout_ms":45000},"default_mode":"auto_fallback","default_proxy_id":null,"domain_r` |
| 12 | **FAIL** | Global search after pinning opds:beta selects beta with 首选置顶 | `status=200 best_source_id=opds:alpha best_score=100 best_reasons=["状态正常","1ms","稳定 100%","自建直连"] items=[{"source_id":"opds:alpha","score":100,"is_recommended":true,"reasons":["状态正常","1ms","稳定 100%","自建直连"]},{"source_id":"opds:beta","score":100,"is_recommended"` |
| 13 | **PASS** | POST /api/sources/network/clear-cache | `status=200 body={"ok":true,"runtime":{"auto_failed_total":0,"auto_solved_total":0,"cleared_hosts":{},"learned_proxy_hosts":{},"source_telemetry":{"opds:alpha":{"avg_latency_ms":1,"cf_auto_solved":0,"cf_challenges":0,` |
| 14 | **PASS** | No horizontal overflow [820x1180 (iPad Portrait) / Discover base] | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 15 | **PASS** | No horizontal overflow [820x1180 (iPad Portrait) / Network Center ranking tab] | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 16 | **PASS** | No horizontal overflow [820x1180 (iPad Portrait) / Network Center routing tab] | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 17 | **PASS** | No horizontal overflow [820x1180 (iPad Portrait) / Network Center cf tab] | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 18 | **PASS** | Network Center 3 tabs & controls [820x1180 (iPad Portrait)] | `ranking/routing/cf verified` |
| 19 | **PASS** | Dedup card renders 智能选优 & open-best [820x1180 (iPad Portrait)] | `{"text":"Frieren Vol.1\n智能选优 · Source Alpha Fast (100分)\nOPDS 自建库\n共 2 个可用源\n状态正常 · 1ms · 稳定 100% · 自建直连\n最优直达\n全部 2 源","hasSmartBadge":true,"hasOpenBestBtn":true,"openBestVal":"0"}` |
| 20 | **PASS** | No horizontal overflow [820x1180 (iPad Portrait) / Global search dedup card] | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 21 | **PASS** | Dedup card expands source list with pin button [820x1180 (iPad Portrait)] | `` |
| 22 | **PASS** | No horizontal overflow [820x1180 (iPad Portrait) / Dedup source list expanded] | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 23 | **FAIL** | Online manga modal shows multi-source backup bar [820x1180 (iPad Portrait)] | `{"hasBar":true,"barText":"同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分","barHtml":"\n            <span class=\"text-muted\" style=\"font-size:12px;flex-shrink:0;\">同作品多源（按综合评分）：</span>\n            <div class=\"online-backup-chips\">\n              \n ` |
| 24 | **PASS** | No horizontal overflow [820x1180 (iPad Portrait) / Online manga modal before switch] | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 25 | **PASS** | Online manga modal switches to candidate 1 [820x1180 (iPad Portrait)] | `before=alpha expect=Frieren Vol.1 after=Frieren [完整版]` |
| 26 | **PASS** | No horizontal overflow [820x1180 (iPad Portrait) / Online manga modal after switch] | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 27 | **PASS** | No horizontal overflow [1180x820 (iPad Landscape) / Discover base] | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 28 | **PASS** | No horizontal overflow [1180x820 (iPad Landscape) / Network Center ranking tab] | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 29 | **PASS** | No horizontal overflow [1180x820 (iPad Landscape) / Network Center routing tab] | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 30 | **PASS** | No horizontal overflow [1180x820 (iPad Landscape) / Network Center cf tab] | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 31 | **PASS** | Network Center 3 tabs & controls [1180x820 (iPad Landscape)] | `ranking/routing/cf verified` |
| 32 | **PASS** | Dedup card renders 智能选优 & open-best [1180x820 (iPad Landscape)] | `{"text":"Frieren Vol.1\n智能选优 · Source Alpha Fast (100分)\nOPDS 自建库\n共 2 个可用源\n状态正常 · 3ms · 稳定 100% · 自建直连\n最优直达\n全部 2 源","hasSmartBadge":true,"hasOpenBestBtn":true,"openBestVal":"0"}` |
| 33 | **PASS** | No horizontal overflow [1180x820 (iPad Landscape) / Global search dedup card] | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 34 | **PASS** | Dedup card expands source list with pin button [1180x820 (iPad Landscape)] | `` |
| 35 | **PASS** | No horizontal overflow [1180x820 (iPad Landscape) / Dedup source list expanded] | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 36 | **FAIL** | Online manga modal shows multi-source backup bar [1180x820 (iPad Landscape)] | `{"hasBar":true,"barText":"同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分","barHtml":"\n            <span class=\"text-muted\" style=\"font-size:12px;flex-shrink:0;\">同作品多源（按综合评分）：</span>\n            <div class=\"online-backup-chips\">\n              \n ` |
| 37 | **PASS** | No horizontal overflow [1180x820 (iPad Landscape) / Online manga modal before switch] | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 38 | **PASS** | Online manga modal switches to candidate 1 [1180x820 (iPad Landscape)] | `before=alpha expect=Frieren Vol.1 after=Frieren [完整版]` |
| 39 | **PASS** | No horizontal overflow [1180x820 (iPad Landscape) / Online manga modal after switch] | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 40 | **PASS** | No horizontal overflow [375x1180 (iPad Split-View) / Discover base] | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 41 | **PASS** | No horizontal overflow [375x1180 (iPad Split-View) / Network Center ranking tab] | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 42 | **PASS** | No horizontal overflow [375x1180 (iPad Split-View) / Network Center routing tab] | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 43 | **PASS** | No horizontal overflow [375x1180 (iPad Split-View) / Network Center cf tab] | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 44 | **PASS** | Network Center 3 tabs & controls [375x1180 (iPad Split-View)] | `ranking/routing/cf verified` |
| 45 | **PASS** | Dedup card renders 智能选优 & open-best [375x1180 (iPad Split-View)] | `{"text":"Frieren Vol.1\n智能选优 · Source Alpha Fast (100分)\nOPDS 自建库\n共 2 个可用源\n状态正常 · 2ms · 稳定 100% · 自建直连\n最优直达\n全部 2 源","hasSmartBadge":true,"hasOpenBestBtn":true,"openBestVal":"0"}` |
| 46 | **PASS** | No horizontal overflow [375x1180 (iPad Split-View) / Global search dedup card] | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 47 | **PASS** | Dedup card expands source list with pin button [375x1180 (iPad Split-View)] | `` |
| 48 | **PASS** | No horizontal overflow [375x1180 (iPad Split-View) / Dedup source list expanded] | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 49 | **FAIL** | Online manga modal shows multi-source backup bar [375x1180 (iPad Split-View)] | `{"hasBar":true,"barText":"同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分","barHtml":"\n            <span class=\"text-muted\" style=\"font-size:12px;flex-shrink:0;\">同作品多源（按综合评分）：</span>\n            <div class=\"online-backup-chips\">\n              \n ` |
| 50 | **PASS** | No horizontal overflow [375x1180 (iPad Split-View) / Online manga modal before switch] | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 51 | **PASS** | Online manga modal switches to candidate 1 [375x1180 (iPad Split-View)] | `before=alpha expect=Frieren Vol.1 after=Frieren [完整版]` |
| 52 | **PASS** | No horizontal overflow [375x1180 (iPad Split-View) / Online manga modal after switch] | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 53 | **PASS** | Zero console.error across all 3 viewports | `[]` |
| 54 | **PASS** | Zero pageerror across all 3 viewports | `[]` |
| 55 | **PASS** | Zero HTTP >= 400 across all 3 viewports | `[]` |

### Failed Checks Detail

1. `[FAIL] Global search after pinning opds:beta selects beta with 首选置顶 :: status=200 best_source_id=opds:alpha best_score=100 best_reasons=["状态正常","1ms","稳定 100%","自建直连"] items=[{"source_id":"opds:alpha","score":100,"is_recommended":true,"reasons":["状态正常","1ms","稳定 100%","自建直连"]},{"source_id":"opds:beta","score":100,"is_recommended":false,"reasons":["首选置顶","状态正常","1ms","稳定 100%"]}]`
2. `[FAIL] Online manga modal shows multi-source backup bar [820x1180 (iPad Portrait)] :: {"hasBar":true,"barText":"同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分","barHtml":"\n            <span class=\"text-muted\" style=\"font-size:12px;flex-shrink:0;\">同作品多源（按综合评分）：</span>\n            <div class=\"online-backup-chips\">\n              \n                <button type=\"button\" class=\"chip active\" data-switch-candidate=\"0\">\n                  <span>opds:alpha</span>\n                </button>\n              \n                <button type=\"button\" class=\"chip \" data-switch-candidate=","hasCandidate1":true,"modals":[{"tag":"DIV","cls":"modal-root","hidden":false,"display":"block","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"},{"tag":"DIV","cls":"modal-backdrop ","hidden":false,"display":"flex","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"},{"tag":"DIV","cls":"modal-panel is-wide","hidden":false,"display":"flex","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"}]}`
3. `[FAIL] Online manga modal shows multi-source backup bar [1180x820 (iPad Landscape)] :: {"hasBar":true,"barText":"同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分","barHtml":"\n            <span class=\"text-muted\" style=\"font-size:12px;flex-shrink:0;\">同作品多源（按综合评分）：</span>\n            <div class=\"online-backup-chips\">\n              \n                <button type=\"button\" class=\"chip active\" data-switch-candidate=\"0\">\n                  <span>opds:alpha</span>\n                </button>\n              \n                <button type=\"button\" class=\"chip \" data-switch-candidate=","hasCandidate1":true,"modals":[{"tag":"DIV","cls":"modal-root","hidden":false,"display":"block","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"},{"tag":"DIV","cls":"modal-backdrop ","hidden":false,"display":"flex","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"},{"tag":"DIV","cls":"modal-panel is-wide","hidden":false,"display":"flex","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"}]}`
4. `[FAIL] Online manga modal shows multi-source backup bar [375x1180 (iPad Split-View)] :: {"hasBar":true,"barText":"同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分","barHtml":"\n            <span class=\"text-muted\" style=\"font-size:12px;flex-shrink:0;\">同作品多源（按综合评分）：</span>\n            <div class=\"online-backup-chips\">\n              \n                <button type=\"button\" class=\"chip active\" data-switch-candidate=\"0\">\n                  <span>opds:alpha</span>\n                </button>\n              \n                <button type=\"button\" class=\"chip \" data-switch-candidate=","hasCandidate1":true,"modals":[{"tag":"DIV","cls":"modal-root","hidden":false,"display":"block","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"},{"tag":"DIV","cls":"modal-backdrop ","hidden":false,"display":"flex","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"},{"tag":"DIV","cls":"modal-panel is-wide","hidden":false,"display":"flex","text":"Frieren [完整版]\n同作品多源（按综合评分）：\nopds:alpha\nSource Beta Backup · 100分\nFrieren [完整版]\nKanehito Yamada · opds:alpha\nunknown\nRTL\n\nMock OPDS manga entry for Frieren falsifier test.\n\n在线阅读\n下载前 5 话\n章节列表（1）\nFrieren [完整版]\n#1\nSource Alpha Fast\n下载\n直读"}]}`

### Root Cause Analysis (Smart Ranker Pinning Bug)

Observed live behavior when pinning `opds:beta` via `PUT /api/sources/network` with `source_priorities: { "opds:beta": 30 }`:
- `PUT /api/sources/network` correctly saved `source_priorities: { "opds:beta": 30 }`.
- Subsequent `POST /api/sources/search/global` (`{ query: "Frieren" }`) tagged `opds:beta` with `reasons: ["首选置顶", "状态正常", "1ms", "稳定 100%"]`.
- **However**, both `opds:alpha` and `opds:beta` reached the score ceiling `score: 100` (clamped to `0..=100`). Because the ranking comparator compares the **clamped** `score` (`100 == 100`) rather than prioritizing `source_priorities` (or unclamped score) ahead of clamping, `opds:alpha` remained #1 (`best_source_id: "opds:alpha"`, `is_recommended: true`) and the user-pinned `opds:beta` remained #2 (`is_recommended: false`).

Relevant lines in `rust-reader/crates/source-engine/src/dedup.rs`:
```rust

```

### Raw Run Summary & Cleanup

```text
=== SUMMARY ===
{
  "total": 55,
  "passed": 51,
  "failed": 4,
  "consoleErrors": [],
  "pageErrors": [],
  "httpErrors": []
}


Cleanup: NO_STRAY_YEJIAN
```

---

## Round 2 Re-Verification

- **Verdict**: **PASS** (22 passed, 0 failed)
- **Runtime**: `yejian-desktop.exe` on port `18696`, two live local mock OPDS servers (`Source Alpha Fast` with cover + PSE stream `count=2`, `Source Beta Backup` without cover + toggleable `/series/frieren` chapters endpoint returning `200` / `500`), headless Chrome CDP across `820×1180`, `1180×820`, and `375×1180`.

| # | Status | Check | Evidence / Detail |
| --- | --- | --- | --- |
| 1 | **PASS** | Server boot & health ready | `port=18696` |
| 2 | **PASS** | Register OPDS Alpha (`Source Alpha Fast`) | `POST /api/sources/opds/servers` -> `status=200`, `id="alpha"` |
| 3 | **PASS** | Register OPDS Beta (`Source Beta Backup`) | `POST /api/sources/opds/servers` -> `status=200`, `id="beta"` |
| 4 | **PASS** | Pre-pin global search picks `opds:alpha` as best | `best_source_id="opds:alpha"`, `best_score=100`, `items[0].source_id="opds:alpha"` (`is_recommended=true`) |
| 5 | **PASS** | Pin `opds:beta=30` via `PUT /api/sources/network` | `status=200`, `source_priorities={"opds:beta":30}` |
| 6 | **PASS** | **Bug 1 Fix**: pinned `opds:beta` becomes best with `首选置顶` | `best_source_id="opds:beta"`, `items[0].source_id="opds:beta"`, `items[0].is_recommended=true`, `best_reasons=["首选置顶","状态正常","2ms","稳定 100%"]` |
| 7 | **PASS** | No horizontal overflow `[820x1180 / Discover search results]` | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 8 | **PASS** | **Bug 2 Fix** `[820x1180]`: candidate 0 chip | `Source Beta Backup · 100分` (`chip active`, not `opds:beta`) |
| 9 | **PASS** | **Bug 2 Fix** `[820x1180]`: candidate 1 chip | `Source Alpha Fast · 100分` (`chip`, not `opds:alpha`) |
| 10 | **PASS** | No horizontal overflow `[820x1180 / Online manga modal open]` | `scrollWidth=820, innerWidth=820, bodyScrollWidth=820` |
| 11 | **PASS** | No horizontal overflow `[1180x820 / Discover search results]` | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 12 | **PASS** | **Bug 2 Fix** `[1180x820]`: candidate 0 chip | `Source Beta Backup · 100分` (`chip active`, not `opds:beta`) |
| 13 | **PASS** | **Bug 2 Fix** `[1180x820]`: candidate 1 chip | `Source Alpha Fast · 100分` (`chip`, not `opds:alpha`) |
| 14 | **PASS** | No horizontal overflow `[1180x820 / Online manga modal open]` | `scrollWidth=1180, innerWidth=1180, bodyScrollWidth=1180` |
| 15 | **PASS** | No horizontal overflow `[375x1180 / Discover search results]` | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 16 | **PASS** | **Bug 2 Fix** `[375x1180]`: candidate 0 chip | `Source Beta Backup · 100分` (`chip active`, not `opds:beta`) |
| 17 | **PASS** | **Bug 2 Fix** `[375x1180]`: candidate 1 chip | `Source Alpha Fast · 100分` (`chip`, not `opds:alpha`) |
| 18 | **PASS** | No horizontal overflow `[375x1180 / Online manga modal open]` | `scrollWidth=375, innerWidth=375, bodyScrollWidth=375` |
| 19 | **PASS** | Zero `console.error` across all 3 viewports | `[]` |
| 20 | **PASS** | Zero `pageerror` across all 3 viewports | `[]` |
| 21 | **PASS** | Zero HTTP `>= 400` across all 3 viewports | `[]` |
| 22 | **PASS** | **Real Auto-Failover** (`failBetaChapters=true`) | Beta `/series/frieren` returned `500` (proxied as `502` on `/api/sources/opds%3Abeta/chapters`), modal automatically failed over to `Source Alpha Fast` (`[data-switch-candidate="1"].active`, `c0Active=false`, `c1Active=true`, `chapterRows=1`, `章节列表（1） Frieren [完整版]`, `0 pageerror`) |

### Round 2 Cleanup

- Spawned `yejian-desktop.exe` and headless Chrome killed (`CLEAN_PROCESSES`).
- Removed `.scratch/v71-r2/` and `.scratch/tmp/`.

