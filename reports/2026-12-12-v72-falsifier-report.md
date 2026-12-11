# v7.2 Independent Falsifier Verification Report

**Date**: 2026-12-12  
**Role**: Independent Falsifier (`AGENTS.md` Rule 5 — black-box execution, zero source files read)  
**Overall Verdict**: **FAIL** (Step 1 PASS, Step 2 Test 1 PASS, Step 2 Test 2 **FAIL — 2 real defects exposed**)

---

## Summary Table

| Check | Status | Key Evidence |
|---|---|---|
| Step 1: Serialized Offline Rust Tests | **PASS** | `cargo test --offline -j 1 -p yejian-core -p yejian-sources -p yejian-translator -p yejian-server -- --test-threads=1` → **204 passed, 3 ignored** (19 suites, 49.88s, exit code 0) |
| Step 2 — Test 1: Concurrent Download + Per-Page Retry | **PASS** | `status="completed"`, `completed_pages=4`, `failed_pages=0`, `book_id="27ddfacc0c16e6e916725b064f480ff8beed56aaa326bb5ec8890f96182854d1"` in `GET /api/library` with `page_count=4`, `maxInFlight=4` (`>= 2`), `page1Hits=2` (`>= 2`) |
| Step 2 — Test 2: Updates Dead-Source Auto-Failover | **FAIL** | Exact spec run: `source_id="opds:primary_src"`, `health="healthy"`, `last_error=null` (0 HTTP calls to primary or backup). Diagnostic `nav_url`-only run: `source_id="opds:primary_src"`, `health="degraded"`, `last_error="[network] HTTP 500: upstream server error at http://127.0.0.1:62021/series/frieren"` (backup queried with un-normalized `q=Frieren%20%5B%E5%AE%8C%E6%95%B4%E7%89%88%5D`) |

---

## Step 1: Serialized Offline Rust Tests

Command:
```bash
mkdir -p .scratch/tmp .scratch/v72-run && TMP="D:/Documents/aidoku/.scratch/tmp" TEMP="D:/Documents/aidoku/.scratch/tmp" bash -c 'cd rust-reader && cargo test --offline -j 1 -p yejian-core -p yejian-sources -p yejian-translator -p yejian-server -- --test-threads=1'
```

Result:
- Exit code: `0`
- Output: `cargo test: 204 passed, 3 ignored (19 suites, 49.88s)`

---

## Step 2: Live Socket E2E Verification (`yejian-desktop.exe` on port `18699`)

Server launched with:
```
D:/Documents/aidoku/rust-reader/target/debug/yejian-desktop.exe \
  --data-dir D:/Documents/aidoku/.scratch/v72-run/data \
  --ui-dir D:/Documents/aidoku/rust-reader/web-ui \
  --port 18699 --token {{SECRET_9t3u4y5i}} --no-open
```

Note on API shape observed live:
- Source browse endpoint is `POST /api/sources/opds:primary_src/browse` (returns `{ entries: [...] }`).
- Updates endpoints (`GET /api/library/updates`, `POST /api/library/updates/check`) return `{ groups: [...] }`.

### Test 1: Concurrent Download + Per-Page 503 Auto-Retry — **PASS**

Mock `primary_src` served `/pages/{n}` with a `250ms` delay and returned `503 Service Unavailable` on the very first request to `/pages/1`, returning a valid 4×4 PNG on all other requests and on `/pages/1` retry.

Observed assertions:
- `POST /api/sources/opds/servers` registered `primary_src` (`opds:primary_src`) and `backup_src` (`opds:backup_src`) with HTTP `200`.
- `POST /api/downloads/enqueue` queued and completed the 4-page PSE chapter.
- `GET /api/downloads` final task state:
  - `status`: `"completed"`
  - `completed_pages`: `4`
  - `failed_pages`: `0`
  - `book_id`: `"27ddfacc0c16e6e916725b064f480ff8beed56aaa326bb5ec8890f96182854d1"`
- `GET /api/library` confirmed the imported book exists with `page_count: 4` and `has_cover: true`.
- Mock server telemetry:
  - `Primary hits`: `["GET /opds (dead=false)","GET /pages/0 (dead=false)","GET /pages/1 (dead=false)","GET /pages/2 (dead=false)","GET /pages/3 (dead=false)","GET /pages/1 (dead=false)"]`
  - `maxInFlight = 4` (`>= 2` — concurrent downloads confirmed)
  - `page1Hits = 2` (`>= 2` — 503 transient failure auto-retried and recovered)

### Test 2: Updates Dead-Source Auto-Failover — **FAIL**

Two distinct defects were caught during Test 2:

#### Defect 1 (Exact Spec Scenario): OPDS `get_chapters` short-circuits offline when an entry has both `pse:stream` and `rel="subsection"` (`nav_url`)
- In the exact-spec run, `primary_src`'s `/opds` entry `"Frieren [完整版]"` included both `rel="http://vaemendis.net/opds-pse/stream"` (`pse:count="4"`) and `rel="subsection"` (`/series/frieren`).
- The server encoded both into `manga_key`:
  `{"nav_url":"http://127.0.0.1:55127/series/frieren","pse_count":4,"pse_url":"http://127.0.0.1:55127/pages/{pageNumber}",...}`.
- After flipping `primaryDead = true` (making `/opds` and `/series/frieren` return `500 Internal Server Error`), `POST /api/library/updates/check` made **zero HTTP requests** to either `primary_src` or `backup_src`:
  - `Primary hits` (no new hits after Test 1): `["GET /opds (dead=false)","GET /pages/0 (dead=false)","GET /pages/1 (dead=false)","GET /pages/2 (dead=false)","GET /pages/3 (dead=false)","GET /pages/1 (dead=false)"]`
  - `Backup hits`: `[]`
- Response for `"Frieren [完整版]"`:
  - `source_id`: `"opds:primary_src"` (expected `"opds:backup_src"`)
  - `health`: `"healthy"`
  - `last_error`: `null` (expected string containing `"已自动换源"`)
- **Impact**: Any followed OPDS work whose catalog entry carries an inline `pse:stream` link alongside a subsection link never performs a network call during update checks, falsely reports `healthy` even when the upstream OPDS server is returning `500`, and never triggers dead-source failover.

#### Defect 2 (Diagnostic `nav_url`-Only Scenario): Auto-failover queries backup OPDS source with the un-normalized raw title (`Frieren [完整版]`) instead of the normalized title (`Frieren`)
- To isolate whether dead-source failover works once `get_chapters` actually hits the dead server, a diagnostic run omitted the inline `pse:stream` link from `/opds` so `manga_key` had `pse_url: null` and `nav_url: "http://.../series/frieren"` (where `/series/frieren` returned the 4-page PSE chapter).
- Test 1 again passed completely (`status="completed"`, `completed_pages=4`, `failed_pages=0`, `maxInFlight=4`, `page1Hits=2`).
- After flipping `primaryDead = true`, `POST /api/library/updates/check` **did** contact `/series/frieren`, received `HTTP 500`, and **did** trigger failover against `opds:backup_src`.
- However, look at the exact HTTP requests sent to `backup_src`:
  - `Primary hits`: `[..., "GET /series/frieren (dead=true)"]`
  - `Backup hits`: `["GET /opds", "GET /opds?q=Frieren%20%5B%E5%AE%8C%E6%95%B4%E7%89%88%5D"]`
- Because the failover search sent the raw un-normalized query `q=Frieren [完整版]` instead of stripping bracketed tags/suffixes to `q=Frieren` (or matching against normalized titles), `backup_src` (which holds `"Frieren Vol.1"` and filters by `?q=...`) returned 0 matching entries.
- Resulting update group for `"Frieren [完整版]"`:
  - `source_id`: `"opds:primary_src"` (expected `"opds:backup_src"`)
  - `health`: `"degraded"` (expected `"healthy"`)
  - `last_error`: `"[network] HTTP 500: upstream server error at http://127.0.0.1:62021/series/frieren"` (expected string containing `"已自动换源"`)
- **Impact**: Cross-source auto-failover fails whenever the primary source title contains edition/release annotations such as `[完整版]` while the backup source lists the work under a cleaner or differently suffixed title (e.g. `"Frieren Vol.1"`).

---

## Recommendations for Developer

1. **OPDS `get_chapters` / Update Check Precedence**: When an OPDS entry has a `nav_url` (subsection link), prefer fetching `nav_url` (or validate server liveness / refresh feed) instead of blindly returning a cached offline PSE chapter from `manga_key`, so dead OPDS servers actually surface errors during `POST /api/library/updates/check`.
2. **Failover Search Query Normalization**: Normalize the followed work's title before issuing cross-source search queries during auto-failover (e.g., strip bracketed/parenthesized tags like `[完整版]`, `(Raw)`, volume suffixes, etc., or retry with the normalized query when the raw query returns no match), so `opds:backup_src` receives `q=Frieren` and matches `"Frieren Vol.1"`.

---

## Cleanup Confirmation

- Spawned `yejian-desktop.exe` process terminated cleanly in `finally`.
- `.scratch/v72-run/` and `.scratch/tmp/` removed.

---

## Round 2 Re-Verification

**Verdict**: **PASS** (Test 1 PASS, Test 2 PASS — both Round 1 defects verified fixed on rebuilt `yejian-desktop.exe`, zero source files read)

### Setup
- Binary: `D:/Documents/aidoku/rust-reader/target/debug/yejian-desktop.exe` (`41.4M`) launched on port `18699` with `--data-dir D:/Documents/aidoku/.scratch/v72-r2/data --ui-dir D:/Documents/aidoku/rust-reader/web-ui --port 18699 --token {{SECRET_0u4v5z6j}} --no-open`.
- Registered mock OPDS 1.2 + PSE servers via `POST /api/sources/opds/servers`:
  - `opds:primary_src` (`http://127.0.0.1:59455/opds`): `/opds` listed `"Frieren [完整版]"` with **both** `rel="subsection" href="/series/frieren"` and `pse:stream` (`pse:count="4"`). `/series/frieren` returned 1 chapter (`"Ch.1"`, `pse:count="4"`). `/pages/{n}` delayed `250ms` and returned a valid 4×4 PNG, with `/pages/1` returning HTTP `503` on hit #1 and `200` on retry.
  - `opds:backup_src` (`http://127.0.0.1:59456/opds`): `/opds` listed `"Frieren Vol.1"` (`pse:count="2"`), filtered strictly by `?q=` case-insensitive substring, and recorded every received query string.

### Test 1: Browse + Fetch Chapters + Concurrent Download + Per-Page 503 Auto-Retry — **PASS**
- `POST /api/sources/opds:primary_src/browse` → HTTP `200`, returned `"Frieren [完整版]"`.
- `GET /api/sources/opds:primary_src/chapters?manga_key=...` → HTTP `200`, hit `GET /series/frieren (dead=false)` (`hitSeriesDuringChFetch = true`), returned 1 chapter (`"Ch.1"`).
- `POST /api/downloads/enqueue` + poll `GET /api/downloads` → final task (`dl_1797013520938_276def78`):
  - `status`: `"completed"`
  - `completed_pages`: `4` (`=== 4`)
  - `failed_pages`: `0` (`=== 0`)
  - `book_id`: `"360928f5d536b41e31153bf2d7f8d2d181b3c7ddd6cabdb10c80d647a1f4c23a"`
- `GET /api/library` confirmed `book_id` present with `page_count: 4` (`=== 4`) and `has_cover: true`.
- Mock server telemetry:
  - `maxInFlight = 4` (`>= 2`)
  - `page1Hits = 2` (`>= 2`)

### Test 2: Updates Dead-Source Auto-Failover & Query Normalization — **PASS**
- Flipped `primaryDead = true` (`/opds` and `/series/frieren` return HTTP `500`), called `POST /api/library/updates/check` → HTTP `200`.
- `primary_src` hits: `["GET /opds (dead=false)", "GET /series/frieren (dead=false)", "GET /pages/0 (dead=false)", "GET /pages/1 (dead=false)", "GET /pages/2 (dead=false)", "GET /pages/3 (dead=false)", "GET /pages/1 (dead=false)", "GET /series/frieren (dead=true)"]` — confirms `nav_url` is fetched on update check even when `manga_key` also carries inline `pse:stream` (Round 1 Defect 1 fixed).
- `backup_src` hits: `["GET /opds", "GET /opds?q=Frieren"]`; query strings: `["?q=Frieren"]`; `q` values: `["Frieren"]` — received cleaned query `q=Frieren` and **never** `Frieren [完整版]` (Round 1 Defect 2 fixed).
- Returned `"Frieren [完整版]"` update group:
  - `source_id`: `"opds:backup_src"` (`=== "opds:backup_src"`)
  - `health`: `"healthy"` (`=== "healthy"`)
  - `last_error`: `"原源异常，已自动换源至「Backup Source」续追"` (`includes("已自动换源") === true`)
  - `latest_chapter`: `"Frieren Vol.1"`, `unread_count`: `1`

### Round 2 Cleanup Confirmation
- Spawned `yejian-desktop.exe` process terminated cleanly (`tasklist` confirmed 0 running instances).
- `.scratch/v72-r2/` and `.scratch/tmp/` removed.
