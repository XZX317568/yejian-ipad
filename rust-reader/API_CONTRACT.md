# 页间 v6 跨模块精确接口契约（API_CONTRACT）

本文件是 `source-hub`、`translator-ai`、`server-core`、`ipad-ui` 与 `falsifier` 共同遵守的唯一真值接口契约。所有 JSON 字段均使用 `snake_case`。

---

## 一、Rust Crate 契约：`yejian-sources`（`pub mod unified`）

在保留现有 Aidoku 公共导出 100% 不变的前提下，新增 `pub mod unified` 统一三大漫画源生态。

### 核心类型
```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceEcosystem {
    AidokuWasm,
    SuwayomiMihon,
    JsExtension,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JsDialect {
    YejianVenera,
    Mangayomi,
    PaperbackSuwatte,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceHealthState {
    Healthy,
    Degraded,
    ChallengeRequired,
    AuthRequired,
    Offline,
    Broken,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedSourceInfo {
    pub id: String,                 // aidoku:<id> | mihon:<server_id>:<source_id> | js:<id>
    pub ecosystem: SourceEcosystem,
    pub name: String,
    pub lang: String,
    pub version: String,
    pub icon_url: Option<String>,
    pub base_url: Option<String>,
    pub enabled: bool,
    pub supports_filters: bool,
    pub supports_listings: bool,
    pub health: SourceHealthState,
    pub last_error: Option<String>,
    pub js_dialect: Option<JsDialect>,
    pub server_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedManga {
    pub source_id: String,
    pub key: String,
    pub title: String,
    pub cover_url: Option<String>,
    pub authors: Vec<String>,
    pub artists: Vec<String>,
    pub description: Option<String>,
    pub tags: Vec<String>,
    pub status: String,             // "ongoing" | "completed" | "hiatus" | "cancelled" | "unknown"
    pub viewer: String,             // "rtl" | "ltr" | "webtoon" | "vertical" | "unknown"
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedChapter {
    pub key: String,
    pub title: String,
    pub chapter_number: Option<f64>,
    pub volume_number: Option<f64>,
    pub date_uploaded: Option<i64>, // Unix ms
    pub scanlator: Option<String>,
    pub lang: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedPage {
    pub index: usize,
    pub url: Option<String>,
    pub base64_data: Option<String>,
    pub headers: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedMangaPage {
    pub entries: Vec<UnifiedManga>,
    pub has_next_page: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedListing {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedFilterSpec {
    pub id: String,
    pub name: String,
    pub kind: String, // "text" | "select" | "multi_select" | "sort" | "toggle"
    pub options: Vec<String>,
    pub default_value: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceDiagnosis {
    pub kind: String, // "network" | "cloudflare" | "auth" | "rate_limit" | "broken" | "not_found"
    pub message: String,
    pub action_url: Option<String>,
    pub retry_after_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SuwayomiServerConfig {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub auth_mode: String, // "none" | "basic" | "bearer"
    pub username: Option<String>,
    pub password: Option<String>,
    pub token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GlobalSearchSourceResult {
    pub source_id: String,
    pub source_name: String,
    pub ecosystem: SourceEcosystem,
    pub entries: Vec<UnifiedManga>,
    pub has_next_page: bool,
    pub elapsed_ms: u64,
    pub error: Option<SourceDiagnosis>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GlobalSearchReport {
    pub generation: u64,
    pub query: String,
    pub results: Vec<GlobalSearchSourceResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationChapterInput {
    pub chapter_id: String,
    pub title: String,
    pub chapter_number: Option<f64>,
    pub volume_number: Option<f64>,
    pub current_page: usize,
    pub page_count: usize,
    pub completed: bool,
    pub explicitly_unread: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationMatchItem {
    pub old_chapter_id: String,
    pub new_chapter_key: Option<String>,
    pub match_kind: String,        // "exact_number" | "volume_chapter" | "title_fuzzy" | "unmatched"
    pub preserve_read_state: String, // "completed" | "in_progress" | "explicitly_unread" | "untouched"
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MigrationPreview {
    pub from_source_id: String,
    pub to_source_id: String,
    pub matched_count: usize,
    pub unmatched_count: usize,
    pub items: Vec<MigrationMatchItem>,
}
```

### `UnifiedSourceHub` 核心公开方法
- `UnifiedSourceHub::open(data_dir: &Path) -> Result<Self>`
- `list_sources(&self) -> Vec<UnifiedSourceInfo>`
- `set_source_enabled(&self, id: &str, enabled: bool) -> Result<()>`
- `remove_source(&self, id: &str) -> Result<()>`
- **Aidoku**：`list_aidoku_repos` / `add_aidoku_repo` / `install_aidoku_from_url` / `install_aidoku_bytes`
- **Suwayomi (Mihon/Tachiyomi)**：`list_suwayomi_servers` / `upsert_suwayomi_server` / `remove_suwayomi_server` / `test_suwayomi_server` / `sync_suwayomi_sources` / `list_suwayomi_extensions` / `install_suwayomi_extension`
- **JS 扩展源**：`import_js_source(&self, script: &str, filename_hint: Option<&str>) -> Result<UnifiedSourceInfo>` / `install_js_repo(&self, repo_url: &str) -> Result<Vec<JsRepoEntry>>` / `install_js_from_url(&self, url: &str) -> Result<UnifiedSourceInfo>`
- **统一阅读浏览**：
  - `get_listings(&self, source_id: &str) -> Result<Vec<UnifiedListing>>`
  - `get_filters(&self, source_id: &str) -> Result<Vec<UnifiedFilterSpec>>`
  - `browse(&self, source_id: &str, query: Option<&str>, listing_id: Option<&str>, filters: serde_json::Value, page: u32) -> Result<UnifiedMangaPage>`
  - `get_manga_details(&self, source_id: &str, manga_key: &str) -> Result<UnifiedManga>`
  - `get_chapters(&self, source_id: &str, manga_key: &str) -> Result<Vec<UnifiedChapter>>`
  - `get_pages(&self, source_id: &str, manga_key: &str, chapter_key: &str) -> Result<Vec<UnifiedPage>>`
  - `fetch_image(&self, source_id: &str, url: &str, headers: &BTreeMap<String, String>) -> Result<(Vec<u8>, String)>`
- **并发全源搜索 & 迁移**：
  - `global_search(&self, generation: u64, query: &str, source_ids: Option<Vec<String>>, max_concurrency: usize) -> GlobalSearchReport`
  - `preview_migration(from_source_id: &str, to_source_id: &str, old_chapters: &[MigrationChapterInput], new_chapters: &[UnifiedChapter]) -> MigrationPreview`

---

## 二、Rust Crate 契约：`yejian-translator`

### 核心类型
```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    GeminiNative,
    OpenAiCompatible,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslatorConfig {
    pub enabled: bool,
    pub provider: ProviderKind,
    pub base_url: String,
    pub api_key: String,           // 返回给 UI 时可脱敏，保存时支持保留旧值
    pub model: String,
    pub target_lang: String,       // 默认 "zh-CN"
    pub source_lang: String,       // 默认 "auto"
    pub style_prompt: String,      // 翻译风格说明（自然口语、保留漫画张力等）
    pub prefetch_ahead: usize,     // 默认 2
    pub max_image_edge: u32,       // 默认 1600
    pub strip_aspect_threshold: f32, // 默认 2.4
    pub timeout_secs: u64,         // 默认 45
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BubbleTranslation {
    pub id: String,
    pub box_2d: [u16; 4],          // [ymin, xmin, ymax, xmax] 归一化 0..=1000
    pub kind: String,              // "dialogue" | "thought" | "narration" | "sfx" | "sign"
    pub direction: String,         // "vertical" | "horizontal"
    pub original: String,
    pub translated: String,
    pub notes: String,
    pub bg_color: String,          // "#FFFFFF"
    pub text_color: String,        // "#111111"
    pub confidence: f32,
    pub user_edited: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GlossaryEntry {
    pub source: String,
    pub target: String,
    pub note: String,
    pub locked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageTranslationResult {
    pub page_hash: String,
    pub provider: ProviderKind,
    pub model: String,
    pub target_lang: String,
    pub page_summary: String,
    pub bubbles: Vec<BubbleTranslation>,
    pub suggested_glossary: Vec<GlossaryEntry>,
    pub from_cache: bool,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub latency_ms: u64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslationStats {
    pub cached_pages: u64,
    pub total_prompt_tokens: u64,
    pub total_completion_tokens: u64,
    pub edited_bubbles: u64,
}
```

### `TranslatorService` 核心公开方法
- `TranslatorService::open(data_dir: &Path) -> Result<Self>`
- `get_config(&self) -> TranslatorConfig` / `save_config(&self, cfg: TranslatorConfig) -> Result<()>`
- `test_connection(&self, cfg: Option<TranslatorConfig>) -> Result<serde_json::Value>`
- `translate_page(&self, work_id: &str, page_bytes: &[u8], prev_summaries: &[String], force: bool) -> Result<PageTranslationResult>`
- `get_cached(&self, page_hash: &str) -> Result<Option<PageTranslationResult>>`
- `update_bubble(&self, page_hash: &str, bubble_id: &str, translated: &str, notes: Option<&str>) -> Result<PageTranslationResult>`
- `get_glossary(&self, work_id: &str) -> Result<Vec<GlossaryEntry>>`
- `save_glossary(&self, work_id: &str, entries: Vec<GlossaryEntry>) -> Result<()>`
- `clear_cache(&self) -> Result<u64>`
- `stats(&self) -> Result<TranslationStats>`
- `cancel_work_prefetch(&self, work_id: &str)` / `schedule_prefetch(...)`

---

## 三、HTTP + SSE 统一契约（`yejian-server` ↔ `web-ui`）

### 认证与通用格式
- 所有 `/api/*` 请求支持 `X-Yejian-Token: <token>` 请求头，或 `?token=<token>` 查询参数（供 `<img>`、`EventSource` 使用），或首访写入的 `yejian_token` HttpOnly Cookie。
- 成功响应：`200 OK` JSON；错误响应：`4xx/5xx` JSON `{ "error": "...", "code": "..." }`。
- `GET /api/events`：SSE 事件流，每条 `event: <type>\ndata: <json>\n\n`，事件类型：`connected`、`download_updated`、`translate_done`、`translate_failed`、`updates_checked`、`library_changed`。

### 路由总览
1. **系统与健康**
   - `GET /api/health` → `{ version, data_dir, lan_mode, disk_free_bytes, book_count, source_count, translator_ready }`
   - `GET /api/storage/breakdown` → `{ archives_bytes, covers_bytes, downloads_bytes, cache_bytes, translation_db_bytes, total_bytes }`
   - `POST /api/storage/clean-cache` → `{ freed_bytes, cleaned_items }`
2. **书库与追更**
   - `GET /api/library?q=&category=&sort=&include_trash=0` → `{ books: [...], categories: [...], trash_count }`
   - `POST /api/library/import`（支持 JSON `{ paths: [...] }` 或原始二进制上传 `?filename=xxx.cbz`）→ `{ imported: [...], failed: [...] }`
   - `GET /api/library/:id` → `{ book, chapters, bookmarks, chapter_link, reading_state }`
   - `PATCH /api/library/:id` → `{ category?, favorite?, mark_read?, mark_unread?, title? }`
   - `DELETE /api/library/:id`（软删进回收站） / `POST /api/library/:id/restore` / `DELETE /api/library/:id/permanent`
   - `GET /api/library/updates` → `{ groups: [{ work_key, title, source_id, cover_url, unread_count, latest_chapter, updated_at, health, last_error }] }`
   - `POST /api/library/updates/check` → 触发检查并返回最新分组
3. **阅读器、页流与四级预设**
   - `GET /api/reader/:book_id/pages` → `{ book_id, page_count, current_page, page_fraction, pages: [{ index, width?, height?, url, thumb_url }] }`
   - `GET /api/reader/page/:book_id/:index?max_w=` → 原图或缩放图二进制流（带 `Content-Type`、`ETag`、`Cache-Control`）
   - `GET /api/reader/cover/:book_id` → 封面图二进制流
   - `PUT /api/reader/:book_id/progress` → `{ page, page_fraction, private?, completed?, explicitly_unread? }`
   - `GET /api/reader/prefs?book_id=&source_id=` → `{ effective, layers: { preset, user_default, source_override, book_override }, explanations }`
   - `PUT /api/reader/prefs` → `{ scope: "user_default"|"source"|"book", scope_id?, patch: {...} }`
   - `GET/POST/DELETE /api/reader/bookmarks`（含 `book_id`, `page`, `note`, `excerpt`, `created_at`）
4. **多生态漫画源**
   - `GET /api/sources` → `{ sources: UnifiedSourceInfo[], suwayomi_servers: [...], aidoku_repos: [...], js_repos: [...] }`
   - `PATCH /api/sources/:id` → `{ enabled: bool }` / `DELETE /api/sources/:id`
   - `POST /api/sources/aidoku/repos` / `POST /api/sources/aidoku/install`
   - `POST /api/sources/suwayomi/servers` / `DELETE /api/sources/suwayomi/servers/:id` / `POST /api/sources/suwayomi/servers/:id/test` / `GET /api/sources/suwayomi/servers/:id/extensions` / `POST /api/sources/suwayomi/servers/:id/extensions/install`
   - `POST /api/sources/js/import`（传入 `{ script, filename }` 或 `{ url }`）/ `POST /api/sources/js/repos`
   - `GET /api/sources/:id/listings` / `GET /api/sources/:id/filters`
   - `POST /api/sources/:id/browse` → `{ query?, listing_id?, filters?, page }`
   - `POST /api/sources/search/global` → `{ generation, query, source_ids? }`
   - `GET /api/sources/:id/manga?key=` / `GET /api/sources/:id/chapters?key=` / `GET /api/sources/:id/pages?manga_key=&chapter_key=`
   - `GET /api/sources/proxy-image?source_id=&url=`（透传源 Header 与 Cookie JAR 返回图片流）
   - `POST /api/sources/cookies` → `{ url, cookies: [...], user_agent? }`
   - `POST /api/sources/migrate/preview` / `POST /api/sources/migrate/apply`
5. **下载队列**
   - `GET /api/downloads` → `{ tasks: [...] }`
   - `POST /api/downloads/enqueue` → `{ source_id, manga_key, manga_title, chapter_key, chapter_title, chapter_number?, volume_number?, priority_read? }`
   - `POST /api/downloads/:id/action` → `{ action: "pause"|"resume"|"retry"|"prioritize"|"cancel" }`
6. **多模态大模型翻译**
   - `GET /api/translate/config`（API Key 脱敏返 `api_key_masked` + `has_api_key`）/ `PUT /api/translate/config`
   - `POST /api/translate/test`
   - `POST /api/translate/page` → `{ work_id, book_id?, page_index?, source_id?, image_url?, prev_summaries?, force? }` → `PageTranslationResult`
   - `POST /api/translate/prefetch` → `{ work_id, book_id, current_page, total_pages, direction }`
   - `PUT /api/translate/bubble/:page_hash/:bubble_id` → `{ translated, notes? }`
   - `GET /api/translate/glossary/:work_id` / `PUT /api/translate/glossary/:work_id`
   - `GET /api/translate/stats` / `POST /api/translate/cache/clear`
7. **备份、UI 主题与追踪**
   - `GET/PUT /api/settings/app`（主题：`pure_white` | `warm_paper` | `soft_gray` | `oled_black`；临时夜读开关不覆盖日间选择；自动追更间隔；翻译默认显示模式等）
   - `POST /api/backup/export` / `POST /api/backup/preview` / `POST /api/backup/restore`
   - `GET/PUT /api/trackers`
