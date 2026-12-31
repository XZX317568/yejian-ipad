# 页间 v6 跨模块精确接口契约（API_CONTRACT）

> **历史接口快照**：该契约服务 v6 阶段，不定义新双端同步或当前 Sumi Android 接口。新分支以 [Rust/HTTP 契约](../docs/spec/03-rust-and-http-contracts.md) 为目标，以当前 handlers/tests 为实现事实。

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

/// `yejian_sources::dedup` 跨生态重复漫画智能识别与聚合
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DedupMangaItem {
    pub source_id: String,
    pub source_name: String,
    pub ecosystem: SourceEcosystem,
    pub key: String,
    pub title: String,
    pub cover_url: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DedupMangaGroup {
    pub normalized_title: String,
    pub canonical_title: String,
    pub cover_url: Option<String>,
    pub source_count: usize,
    pub is_duplicate: bool,
    pub items: Vec<DedupMangaItem>,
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
    pub api_key: String,              // 返回给 UI 时可脱敏，保存时支持保留旧值
    pub model: String,
    pub target_lang: String,          // 默认 "zh-CN"
    pub source_lang: String,          // 默认 "auto"
    pub style_prompt: String,         // 翻译风格说明（自然口语、保留漫画张力等）
    pub style_preset: String,         // 文风预设："natural" | "shonen" | "light_novel" | "literal"（默认 "natural"，纳入缓存键隔离）
    pub prefetch_ahead: usize,        // 默认 2
    pub max_image_edge: u32,          // 默认 1600
    pub strip_aspect_threshold: f32,  // 默认 2.4
    pub timeout_secs: u64,            // 默认 45
    #[serde(default = "default_true")]
    pub auto_compact_overflow: bool,  // 溢出气泡自动纯文本精简重译（默认 true）
    #[serde(default = "default_true")]
    pub skip_readable_hanzi: bool,    // 中日可读汉字免遮盖（默认 true；参与缓存键）
    #[serde(default = "default_true")]
    pub smart_sfx_style: bool,        // 拟声词描边 / 复杂招牌浮签智能样式（默认 true；参与缓存键）
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BubbleTranslation {
    pub id: String,
    pub box_2d: [u16; 4],             // [ymin, xmin, ymax, xmax] 归一化 0..=1000
    pub kind: String,                 // "dialogue" | "thought" | "narration" | "sfx" | "sign"
    pub direction: String,            // "vertical" | "horizontal"
    pub original: String,
    pub translated: String,
    pub notes: String,
    pub bg_color: String,             // "#FFFFFF"（原图内边界采样中位底色）
    pub text_color: String,           // "#111111"（WCAG 高对比度字色）
    pub confidence: f32,
    pub user_edited: bool,            // 仅译文/注释人工微调置 true；纯显示态切换不修改此字段
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render_style: Option<String>, // "soft_patch" | "outlined_text" | "floating_note" | "keep_original"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev_render_style: Option<String>, // 切回 keep_original 前备份的原智能样式，恢复覆盖时无损还原
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch_shape: Option<String>,  // "ellipse" | "rounded_rect"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg_uniformity: Option<f32>,   // 原图背景均匀度 0.0..=1.0
    #[serde(default)]
    pub keep_original: bool,          // true 时透明不遮盖原画（自动可读汉字或手动保留原图）
    #[serde(default)]
    pub keep_original_overridden: bool, // true 表示用户显式切换过保留原图/渲染样式（重译时保留偏好）
    #[serde(default)]
    pub compacted: bool,              // true 表示已执行过纯文本精简重译
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BubblePatch {
    pub translated: Option<String>,
    pub notes: Option<String>,
    pub keep_original: Option<bool>,
    pub render_style: Option<String>,
    pub compacted: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GlossaryEntry {
    pub source: String,
    pub target: String,
    pub note: String,
    pub locked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CharacterProfile {
    pub name: String,                 // 规范角色译名
    #[serde(default)]
    pub aliases: Vec<String>,         // 原名/昵称/假名别名
    #[serde(default)]
    pub first_person: String,         // 第一人称自称（如 "俺"/"我"/"在下"）
    #[serde(default)]
    pub speech_style: String,         // 口吻风格/口癖
    #[serde(default)]
    pub relations: String,            // 称谓与人物关系
    #[serde(default)]
    pub locked: bool,                 // true 时参与缓存键哈希并强制注入后续页 Prompt
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DialogueTurn {
    #[serde(default)]
    pub speaker: String,
    #[serde(default)]
    pub original: String,
    pub translated: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactBubbleRequest {
    pub id: String,
    #[serde(default)]
    pub original: String,
    #[serde(default)]
    pub translated: String,
    #[serde(default)]
    pub direction: String,            // "vertical" | "horizontal"
    pub target_max_chars: usize,      // 须 > 0
}

#[derive(Debug, Clone)]
pub enum CompactError {
    BadRequest(String),               // 映射为 HTTP 400 invalid_compact_items
    NotFound(String),                 // 映射为 HTTP 404 page_cache_not_found（0 次上游 VLM 调用）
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
    #[serde(default)]
    pub suggested_characters: Vec<CharacterProfile>,
    #[serde(default)]
    pub recent_dialogues: Vec<DialogueTurn>, // 最近至多 8 条对白/独白/旁白，随微调与精简实时同步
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
- `translate_page_with_context(&self, work_id: &str, page_bytes: &[u8], prev_summaries: &[String], prev_dialogues: &[DialogueTurn], force: bool) -> Result<PageTranslationResult>`
- `translate_region(&self, work_id: &str, page_bytes: &[u8], box_2d: [i32; 4]) -> Result<RegionTranslationResult>`（局部框选精准补译：校验 `box_2d`、按 ~4% 安全外扩裁剪、视觉识别并反算整图 `0..=1000` 坐标、合并写入 `translations.sqlite3` 保留原有气泡与 `user_edited`、真实累加 Token）
- `get_cached(&self, page_hash: &str) -> Result<Option<PageTranslationResult>>` / `get_cached_for_work(&self, page_hash: &str, work_id: Option<&str>) -> Result<Option<PageTranslationResult>>`（按 `work_id` 隔离并优先精确匹配当前激活的 `context_hash`）
- `update_bubble(&self, page_hash: &str, bubble_id: &str, translated: &str, notes: Option<&str>) -> Result<PageTranslationResult>`
- `patch_bubble(&self, page_hash: &str, bubble_id: &str, patch: BubblePatch) -> Result<PageTranslationResult>` / `patch_bubble_for_work(&self, page_hash: &str, bubble_id: &str, patch: BubblePatch, work_id: Option<&str>) -> Result<PageTranslationResult>`（按 `work_id` 隔离并优先写入当前激活的 `context_hash` 缓存行；命中迁移遗留的 `work_id = ''` 旧行时写时复制为目标 `work_id` 独立行且保持旧行只读；单调推进 `created_at` 防同毫秒并列抢占）
- `compact_bubbles(&self, work_id: &str, page_hash: &str, items: Vec<CompactBubbleRequest>) -> Result<PageTranslationResult>`（先校验参数与缓存并剔除 `user_edited` 气泡，再执行无图片纯文本精简；写回时同样对遗留 `work_id = ''` 行做写时复制并单调推进 `created_at`）
- `get_glossary(&self, work_id: &str) -> Result<Vec<GlossaryEntry>>` / `save_glossary(&self, work_id: &str, entries: Vec<GlossaryEntry>) -> Result<()>`
- `get_characters(&self, work_id: &str) -> Result<Vec<CharacterProfile>>` / `save_characters(&self, work_id: &str, entries: Vec<CharacterProfile>) -> Result<()>`
- `clear_cache(&self) -> Result<u64>`
- `stats(&self) -> Result<TranslationStats>`
- `cancel_work_prefetch(&self, work_id: &str)` / `schedule_prefetch(...)` / `schedule_prefetch_with_context(...)`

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
   - `POST /api/migration/preview` 逐份上传原始 Komikku 或 VeneraNext 备份，返回预览 `id` 和作品统计。每批使用 1–4 个互不重复的 `id`。
   - `POST /api/migration/forecast` 接收 `{ ids }`，只读核对。有效预览返回 `{ existing, imported, merged, unchanged, total, examples }`，仍需确认。整批已提交则返回 `{ committed: { imported, merged, unchanged, total } }`，表示该次提交的实际结果，无须再次提交。
   - `POST /api/migration/commit` 接收 `{ ids }`，事务成功后返回 `{ imported, merged, unchanged, total }`。重复提交相同的一组 `id` 只返回原结果。回执仅在当前服务内存中保留，最多 15 分钟、最近 32 批。过期、被淘汰或服务重启后，旧 `id` 无法核对时返回 `422`，可查看迁入书架或重选备份。不能凭书架数量推断本批是否成功。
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
   - `POST /api/sources/search/global` → `{ generation, query, source_ids? }` → `{ generation, query, results: GlobalSearchSourceResult[], dedup_groups: DedupMangaGroup[], duplicate_group_count: usize }`（完全向后兼容，按 `source_count` 降序聚合跨生态同名/近似同名漫画）
   - `GET /api/sources/:id/manga?key=` / `GET /api/sources/:id/chapters?key=` / `GET /api/sources/:id/pages?manga_key=&chapter_key=`
   - `GET /api/sources/proxy-image?source_id=&url=`（透传源 Header 与 Cookie JAR 返回图片流）
   - `POST /api/sources/cookies` → `{ url, cookies: [...], user_agent? }`
   - `POST /api/sources/migrate/preview` / `POST /api/sources/migrate/apply`
5. **下载队列**
   - `GET /api/downloads` → `{ tasks: [...] }`
   - `POST /api/downloads/enqueue` → `{ source_id, manga_key, manga_title, chapter_key, chapter_title, chapter_number?, volume_number?, priority_read? }`
   - `POST /api/downloads/:id/action` → `{ action: "pause"|"resume"|"retry"|"prioritize"|"cancel" }`
6. **多模态大模型翻译**
   - `GET /api/translate/config`（API Key 脱敏返 `api_key_masked` + `has_api_key`，含 `style_preset` / `auto_compact_overflow` / `skip_readable_hanzi` / `smart_sfx_style`）/ `PUT / PATCH /api/translate/config`
   - `POST /api/translate/test`
   - `POST /api/translate/page` → `{ work_id, book_id?, page_index?, source_id?, image_url?, headers?, prev_summaries?, prev_dialogues?, force? }` → `PageTranslationResult`
   - `POST /api/translate/region` → `{ book_id, page_idx, work_id?, box_2d: [ymin, xmin, ymax, xmax] }` → `{ page_hash, added_bubbles, total_bubbles, page }`（`box_2d` 范围 `0..=1000`，非法或 `ymax <= ymin` / `xmax <= xmin` 返 `400 invalid_region_box`；精准裁剪局部图并附约 4% 安全上下文外扩，调用当前 VLM 识别手写注释/角落小字/背景招牌/漏译对白，坐标精确反算回整图 `0..=1000`，生成唯一 `reg_<timestamp>_<i>` ID，合并写入 `translations.sqlite3` 保留该页原有气泡与 `user_edited` 标记并真实累加 Token 统计）
   - `POST /api/translate/prefetch` → `{ work_id, book_id?, current_page, total_pages?, direction?, prev_summaries?, prev_dialogues?, cancel_only? }`（正向前置预译缺省时自动从当前/上一页 SQLite 缓存补齐 `prev_summaries` 与 `prev_dialogues`）
   - `GET /api/translate/cache/:page_hash?work_id=` → `PageTranslationResult`（按 `work_id` 严格隔离不同作品的同图哈希缓存，优先精确匹配当前激活 `context_hash`；省略 `work_id` 时自动回溯该页关联的 `work_id`；未命中返 `404 cache_miss`）
   - `PUT / PATCH /api/translate/bubble/:page_hash/:bubble_id` → `{ work_id?, translated?, notes?, keep_original?, render_style? }` → `PageTranslationResult`（按 `work_id` 隔离并优先命中当前激活 `context_hash` 缓存行；携带非空 `work_id` 或可从同页具名行回溯归属且命中迁移遗留 `work_id = ''` 行时执行写时复制（CoW）隔离归属并保持旧行只读，若仅存在旧库 `work_id = ''` 行且外部旧客户端省略 `work_id` 则走兼容原地更新，官方前端均携带 `work_id`；人工精校跨上下文继承同样严格按 `work_id` 隔离；纯 `keep_original` 切换无损备份/还原原智能样式且不改 `user_edited`；实时同步 `recent_dialogues` 并单调推进 `created_at`）
   - `POST /api/translate/compact` → `{ work_id?, page_hash, items: CompactBubbleRequest[] }` → `PageTranslationResult`（纯文本无图片精简；非法条目返 `400 invalid_compact_items`，无缓存页返 `404 page_cache_not_found`，全为 `user_edited` 时 0 次上游调用直接返原缓存；写回时对遗留 `work_id = ''` 行做写时复制、单调推进 `created_at`，并真实累加本次纯文本 VLM 消耗的 `prompt_tokens` / `completion_tokens`）
   - `POST /api/translate/explain` → `{ work_id?, page_hash?, bubble_id?, original, translated, context? }` → `{ literal, nuance, cultural_note, tone }`（纯文本零图片深度解说气泡字面原意、语气语感、文化梗/注释与语气标签；`original` 与 `translated` 均为空时返 `400 empty_explain_input`；真实累加 Token 统计到 `translations.sqlite3`）
   - `POST /api/translate/recap` → `{ work_id, work_title?, read_summary_limit? }` → `{ has_data, story_recap, key_events, characters: [{ name, role, relation_note }], last_cliffhanger, message? }`（纯文本零图片防剧透前情提要与角色关系速览；仅读取 `translations.sqlite3` 中该 `work_id` 已缓存页面的 `page_summary`（按时间正序取最近 N 条，默认 12 条）、`work_glossary` 与 `work_characters`；`work_id` 为空返 `400 empty_work_id`；三者皆空时 0 次上游调用直接返 `200 { has_data: false, ..., message }`；有数据时调用当前配置的 Gemini Native / OpenAI Compatible 纯文本协议并真实累加 Token 统计到 `extra_token_usage`）
   - `GET / PUT / POST /api/translate/glossary/:work_id` → `{ work_id, entries: GlossaryEntry[] }`
   - `GET / PUT / POST /api/translate/characters/:work_id` → `{ work_id, characters: CharacterProfile[] }`
   - `GET /api/translate/stats` / `POST /api/translate/cache/clear`（`stats` 全表累计真实 `total_prompt_tokens` / `total_completion_tokens`，并在 `cached_pages` / `edited_bubbles` 中排除已被具名 `work_id != ''` 行接管的只读旧基线行，杜绝升级只读命中翻倍）
7. **备份、UI 主题与追踪**
   - `GET/PUT /api/settings/app`（主题：`pure_white` | `warm_paper` | `soft_gray` | `oled_black`；临时夜读开关不覆盖日间选择；自动追更间隔；翻译默认显示模式等）
   - `POST /api/backup/export` / `POST /api/backup/preview` / `POST /api/backup/restore`
   - `GET/PUT /api/trackers`
