# 页间（Yejian）v6 架构蓝图与竞品博采设计书

> 生效日期：2026-12-08（基于用户于 `2026-12-08 01:06:11 +08:00` 正式拍板的四项路线决策）
> 分支：`work/v6-books-reader`
> 定位：**面向 iPad（主力 Air 5 10.9″ / 820×1180）的 Apple Books 级极简舒适、多源生态整合、内置多模态大模型翻译的终极漫画阅读软件**（Windows 作为开发调试与可选局域网算力端）。

---

## 一、产品哲学与 14+ 竞品博采矩阵

### 核心取舍优先级
1. **数据零丢失与遇错可恢复**（升级前自动快照、坏文件隔离、软删回收站、跨源保留旧记录）
2. **阅读精准、跟手与长时间舒适**（Apple Books 级静谧视觉、高分辨率零爆内存、旋转/分屏零失位）
3. **多生态漫画源无缝统一**（Aidoku + Mihon/Suwayomi + JS 扩展源 + 本地全格式在一个书房里自然流转）
4. **世界级无损 AI 漫画翻译**（VLM 跨页语境 + 术语表 + 气泡自适应排版 + 零破坏原图 + 本地缓存）
5. **零花哨干扰的克制交互**（彻底告别 3D 物理书脊、木纹书架、霓虹光晕与广告/弹窗杂讯）

### 博采众长 vs 避坑红线（合并 2026-11-17 调研 E01–E24 与新一代体验）

| 参照对象 | 吸收的核心优点 | 必须彻底避开的缺陷与工程红线 |
|---|---|---|
| **Apple Books** | 纯净白/暖纸/柔灰/真 OLED 纯黑 4 套护眼主题；大方留白；克制排版；悬浮毛玻璃导航；`Aa` 阅读设置浮层；静谧阅读统计 | 避免过度封闭导致无法管理多源和离线文件；避免动画拖慢高频翻页 |
| **Aidoku** | 简洁的源与阅读器分离；`.aix` WASM/QuickJS 扩展；静态+动态筛选；`process_page_image` 后处理；按需查词 | 避开 E04（换源把读了一半标成已读）、E05（条漫切屏/旋转丢失位置）、E18（中文拼音组词未确认就发远程请求）、E19（Cloudflare 弹窗连环轰炸） |
| **Mihon / Tachiyomi** | 海量社区扩展生态；连载分类；备份恢复；换源流程；增量更新 | 避开 E12（不可访问章节长期堵死下载队列）、E13（源改名或 URL 变化导致已有下载失联）、E15（备份与本机文件边界不清）、E16（自动下载重复译本撑爆空间） |
| **TachiyomiSY / Komikku** | 按作品分组的追更页；清晰源故障诊断页；跨源关联与译组偏好；保存搜索与动态筛选；追踪同步 | 避开 E06（同步覆盖本机凭据/新设置）、E07（追踪网站误把番外/小数章标已读）、E20（拆宽页/双页下显示画面与页码不一致） |
| **Suwatte / CDisplayEx** | 四级阅读预设继承（内置日漫/条漫/美漫 → 用户默认 → 来源覆盖 → 作品覆盖）；可逆图像色彩与对比度校正 | 避开 E21（切到条漫后隐藏的裁边等选项仍在生效且找不到关闭入口） |
| **Panels / YACReader** | 单指双击拖缩放；横屏双页 + `spreadOffset` 跨页偏移校正；安全自动裁边；整章缩略图一览；快速回跳刚才位置 | 避开 E03（高清 2700×3494 压缩包解码爆内存闪退）、E08/E09（本地关联/服务器进度写回失效）、E14（存储空间统计口径模糊）、E24（翻页掉帧） |
| **Mangayomi / Venera** | JS 扩展源灵活性；多生态统一书库；跨设备同步思路 | 避开 E01（升级卡死无恢复入口）、E10/E11（单条超长数据卡死整库同步、游标未提交导致反复全量同步）、E17（全源并发搜索卡顿/长中文标题挤坏按钮） |
| **Cotrans / Ichigo / VLM** | 气泡级自然翻译、双语对照、原图一键切换 | 避开传统 OCR+机翻的断句僵硬、人名跨页乱变、硬涂改毁原图、重复翻译反复扣费、长条漫坐标严重漂移 |

---

## 二、总体进程与 Crate 拓扑

采用 **「纯 Rust 核心引擎 + 本地安全 HTTP/SSE 服务 + 原生级 iPad `WKWebView` 壳」** 架构。
**关键优势**：100% 复用 `rust-reader/Cargo.lock` 中已锁定的高性能依赖（`tokio 1.54` / `hyper 1.12` / `reqwest 0.13` / `rusqlite 0.32` / `rquickjs 0.11` / `wasmi 2.0` / `scraper 0.27` / `image 0.25` / `zip` / `rars` / `tar` / `aes` / `sha2` / `hmac` / `base64`），**零新增重型外部 SDK，iPad IPA 体积可脱离 `egui/wgpu` 与 24MB 静态字体大幅瘦身，原生获得 iPadOS CoreText 排版、PingFang SC 字体、原生中文输入法、原生橡皮筋惯性滚动与真毛玻璃效果。**

```text
rust-reader/
├── crates/
│   ├── reader-core/          # [已有] SQLite 书库(schema 4+)、CBZ/ZIP/CBR/TAR/文件夹按页解码、
│   │                         #        进度/重读语义、备份恢复、回收站、30天白名单清缓存
│   ├── source-engine/        # [升级] 统一多生态漫画源引擎（UnifiedSourceHub）
│   │   ├── wasm/             #   生态1：已有 Aidoku .aix (WASM + QuickJS + process_page_image)
│   │   ├── provider.rs       #   统一 SourceProvider trait、统一模型与错误诊断分层
│   │   ├── suwayomi.rs       #   生态2：Mihon / Tachiyomi (Suwayomi GraphQL/REST 适配器 + 扩展管理)
│   │   ├── js_source.rs      #   生态3：QuickJS JS 扩展源沙盒 (Mangayomi / Venera / Paperback 兼容)
│   │   ├── hub.rs            #   统一源注册表、健康监控、带代际守卫的并发全源搜索
│   │   └── migration.rs      #   无损跨源迁移引擎（差异预览 + 保留未匹配旧记录）
│   ├── translator/           # [新增] 世界级多模态大模型漫画翻译引擎 (yejian-translator)
│   │   ├── provider.rs       #   TranslationProvider trait + Gemini Native + OpenAI Compatible
│   │   ├── preprocess.rs     #   高清页最优缩放 + 长条漫智能重叠切条 + 坐标无损映射
│   │   ├── glossary.rs       #   作品术语表 + 前 2 页跨页语境记忆
│   │   ├── cache.rs          #   translations.sqlite3 缓存、人工微调持久化与 Token 统计
│   │   └── scheduler.rs      #   当前页抢占优先 + 静默预译 N+1/N+2 + 翻页取消守卫
│   └── yejian-server/        # [新增] 本地高速 HTTP/SSE 核心引擎 + 静态前端托管 + C-ABI 启动器
│       ├── lib.rs            #   start_embedded_server() + #[no_mangle] C-ABI (给 iOS Swift 壳调用)
│       ├── main.rs           #   Windows 桌面调试 / 局域网算力模式可执行入口 (yejian-desktop)
│       ├── auth.rs           #   每会话随机 256-bit Bearer/Cookie Token 防本机跨进程越权
│       ├── state.rs          #   AppState（Library + UnifiedSourceHub + Translator + DownloadManager + Follows + Trackers）
│       ├── downloads.rs      #   持久化按页下载队列、边下边读插队、单页重试、防坏章阻塞
│       ├── prefs.rs          #   四级阅读预设继承引擎 + 主题/显示设置 + 书签摘录持久化
│       └── routes/           #   REST + SSE 路由（library / reader / sources / downloads / translate / system）
├── web-ui/                   # [新增] 生产级 Apple Books 风格 iPad 前端（零构建膨胀，纯净 ES Modules + CSS）
│   ├── index.html
│   ├── css/                  #   tokens / base / shell / library / reader / translate / overlays
│   └── js/                   #   api / sse / state / bridge / library / updates / discover / detail / reader / translate-overlay / settings
└── platform/
    └── ios/                  # [升级] 极薄原生 Swift WKWebView 壳（保留 app.yejian.reader.rust 与 LiveContainer 路径）
        └── Yejian/
            ├── AppDelegate.swift / MainViewController.swift  # 启动 Rust server → 全屏 WKWebView + 原生手势/键盘/状态栏
            └── NativeBridge.swift                            # JS↔Swift 桥：文件选择/分享/屏幕常亮/独立过盾WebView+Cookie同步/触感反馈
```

---

## 三、三大漫画源生态统一规范（`crates/source-engine`）

### 3.1 统一数据与能力契约（`SourceProvider` Trait）
所有生态在进入业务层与 UI 前统一映射为规范化的 `UnifiedSourceInfo`、`Manga`、`Chapter`、`Page`、`Filter`、`Listing`、`SourceHealth`：

- `SourceEcosystem` 枚举：`AidokuWasm` | `SuwayomiMihon` | `JsExtension` | `LocalArchive`
- 统一源 ID 命名空间：`aidoku:<id>`、`mihon:<server_id>:<source_id>`、`js:<dialect>:<id>`，彻底避免跨生态 ID 冲突。
- 统一 `SourceErrorKind` 诊断分层：`NetworkTimeout`、`CloudflareChallenge(url)`、`AuthRequired`、`RateLimited(retry_after_secs)`、`SourceBroken(detail)`、`NotFound` —— UI 据此给出可行动引导，单个源故障永不影响其他源或本地书库。

### 3.2 生态 1：Aidoku `.aix`（WASM + QuickJS）
- 完整复用现有已验证的 `SourceEngine`、`SourceCatalog`、`RepositoryIndex`、`process_page_image`、静态/动态 `Filter` 与全局 Cookie JAR（`add_web_cookies` / `take_web_challenge`）。
- 补齐社区仓库订阅管理、更新检测与失败回退旧版能力。

### 3.3 生态 2：Mihon / Tachiyomi 生态（`SuwayomiProvider`）
- **为何以 Suwayomi 协议作为主力接入**：iOS 平台无法合法运行 Android Dalvik/ART `.apk` DEX 字节码；通过直连 **Suwayomi-Server**（可在用户 Windows 电脑、NAS 或任意主机一键运行，零维护负担），iPad 可以 100% 原生使用全部 1000+ Mihon / Tachiyomi / Keiyoushi 官方扩展，画质和更新速度与原生完全一致！
- **完整协议支持**：
  - 支持配置 1 个或多个 Suwayomi 实例（地址 + 可选 Basic Auth / Bearer Token + 连通性检测）。
  - 优先使用 Suwayomi GraphQL (`/api/graphql`)，自动降级兼容经典 REST (`/api/v1`)。
  - 支持：获取已安装扩展与源列表、搜索/热门/最新、应用 Mihon 筛选器、拉取漫画详情与章节、流式代理章节图片（透传必要 Header）、**在页间内直接管理 Suwayomi 扩展仓库并远程安装/更新/卸载 Mihon 扩展**。
  - **独立测试保障**：通过本地轻量 Mock Suwayomi HTTP Server 验证全部 GraphQL & REST 路径、鉴权失败与网络降级。

### 3.4 生态 3：JS 扩展源沙盒（`JsSourceProvider`）
- 直接复用仓库内已编译通过且兼容 iOS arm64 的 **`rquickjs 0.11`**！
- **硬安全边界**：每源独立 QuickJS Runtime，内存硬顶 `32 MiB`，栈硬顶 `512 KiB`，单次脚本调用超时熔断（默认 15s 含网络等待上限 / 纯 CPU 计算 500ms 熔断），禁止任何本地文件系统访问。
- **内置宿主桥 (`__yejian`)**：
  - `__yejian.http(reqJson)`：经 `reqwest` 发请求（自动附带共用 Cookie JAR 与站点 UA，自动识别 Cloudflare 挑战并抛出 `CloudflareChallenge`）
  - `__yejian.htmlParse / htmlSelect / htmlText / htmlAttr`：底层调用 `scraper` 实现零依赖高性能 CSS 选择器
  - `__yejian.base64Encode / base64Decode / sha256 / md5 / hmacSha256 / aesDecrypt`：全部复用已锁定 Rust crate
  - `__yejian.prefGet / prefSet`：按源隔离持久化设置
- **三方言统一兼容垫片（内置 JS Adapter Shim）**：
  1. **Yejian / Venera 风格 (`ComicSource` / `registerSource`)**：原生异步/同步 JS 源协议，最适合社区中文源与自定义源。
  2. **Mangayomi JS 风格 (`class DefaultExtension extends MProvider`)**：提供 `MProvider`、`Client`、`Document`、`SharedPreferences` 兼容层，直接跑海量 Mangayomi JS 仓库源！
  3. **Paperback / Suwatte 风格适配垫片**：提供常用 `App.createRequest`、`cheerio.load` 子集兼容层（底层转调 Rust `scraper`），覆盖主流轻量 JS 源。
- 支持从远程 JSON 仓库 URL 订阅、一键安装、更新、版本回滚、停用，以及直接导入本地 `.js` 源脚本！

### 3.5 并发全源搜索与无损跨源迁移
- **并发全源搜索**：复用并升级 `generation_guard` 理念 —— 带请求代号（新关键词立即作废旧结果）、按源并发信号量控制（默认并发 4，单源超时 12s）、输入法 `compositionend` 防抖（彻底根治 E18）、按源独立展示错误与重试入口。
- **无损跨源迁移**：先给出双侧章节对照预览（精确匹配号 / 仅模糊匹配 / 缺失章），严格分离「当前阅读位置」「已读章节集合」「手动标未读」「书签摘录」，无法匹配的章节保留原源历史记录，**绝不将“读了一半”误标为“已读”（根治 E04）**。

---

## 四、世界级多模态大模型漫画翻译架构（`crates/translator`）

### 4.1 双协议原生支持（用户只需配 API Key）
1. **Gemini Native API**：
   - 端点：`{base_url}/v1beta/models/{model}:generateContent`（默认 `https://generativelanguage.googleapis.com`，推荐模型 `gemini-2.5-flash` 或用户自选任意 Gemini 视觉模型）。
   - 请求体使用 `inline_data` + `generationConfig.responseMimeType = "application/json"` + 严格 `responseSchema`，一次性输出极高精度的归一化 `[ymin, xmin, ymax, xmax]`（0..1000）坐标与译文。
2. **OpenAI Compatible API**：
   - 端点：`{base_url}/chat/completions`（兼容 OpenAI GPT-4o、Claude 兼容中转、DeepSeek/Qwen-VL、本机 Ollama/vLLM）。
   - 请求体使用 `image_url` (`data:image/jpeg;base64,...`) + `response_format: { type: "json_object" }`，辅以健壮的 JSON 容错提取器（自动剥离 Markdown 代码块、修剪越界坐标、剔除重叠度 > 0.85 的重复框）。

### 4.2 结构化翻译输出契约
```json
{
  "page_summary": "本页简短剧情摘要（供下一页语境连贯使用）",
  "bubbles": [
    {
      "id": "b1",
      "box_2d": [120, 640, 295, 810],
      "kind": "dialogue",
      "direction": "vertical",
      "original": "待ってくれ！",
      "translated": "等等我！",
      "notes": "",
      "bg_color": "#FFFFFF",
      "text_color": "#111111",
      "confidence": 0.96
    }
  ],
  "new_glossary": [
    { "source": "ルフィ", "target": "路飞", "note": "主角，男，直爽口吻" }
  ]
}
```

### 4.3 高精度长条漫切条与坐标无损映射（`preprocess.rs`）
- **常规单页/双页**（高宽比 ≤ 2.4）：若最长边 > 1600px，等比缩放至 1600px 并以高质量 JPEG（Q=88）发送；返回 0..1000 归一化坐标天然适配原图分辨率。
- **长条漫超长竖图**（高宽比 > 2.4，如 800×9000）：自动按窗口高度 `1400px`、相邻重叠 `180px` 纵向切片，逐片带上下文发送后，将每片坐标精确反算回整图 `0..1000` 坐标，并对重叠带内 IoU > 0.45 的重复气泡去重合并！彻底解决长条漫直接发送时坐标模糊和漏译问题。

### 4.4 跨页语境 + 术语表 + SQLite 缓存 + 预译调度
- **作品术语表（`work_glossary`）**：按作品 ID 持久化 `source → target + note + locked`，翻译请求自动注入已锁定/高频术语表 + 前 2 页 `page_summary`，保持角色称谓、性别与台词语气高度一致。
- **本地缓存（`translations.sqlite3`）**：主键 `(page_sha256, provider_profile, model, target_lang, glossary_hash)`，保存气泡数组、Token 统计、创建时间与用户人工编辑状态（`user_edited = 1` 时不被普通重译静默覆盖）。
- **静默预译调度器（`scheduler.rs`）**：当前页最高优先级（可立即抢占）；完成后按阅读方向自动后台预译接下来 2 页；快速翻页时通过 `CancellationToken` 自动取消已离屏页面的排队任务；翻译失败时页面给出轻提示与单页重试按钮，**绝不阻塞原图浏览**。

---

## 五、本地 HTTP + SSE API 完整契约（`crates/yejian-server`）

- 默认监听 `127.0.0.1:0`（系统分配空闲端口；Windows 调试模式可用 `--port 18620` 或 `--lan` 开启局域网访问）。
- 鉴权：启动时生成随机 32 字节 Hex Token，注入 `WKWebView` 初始 URL / Header（`X-Yejian-Token` 或 HttpOnly Cookie），防止本机其他恶意进程读取书库或调用用户 API Key。
- 核心路由组：
  - `GET /api/health` — 服务版本、数据目录、磁盘余量、运行模式、安全恢复状态
  - `GET /api/events` — SSE 实时事件流（`download_progress` / `translate_ready` / `translate_error` / `updates_found` / `import_progress`）
  - **书库**：`GET /api/library`、`POST /api/library/import`、`GET /api/library/:id`、`PATCH /api/library/:id`（分类/收藏/标未读/标已读/置顶）、`DELETE /api/library/:id`（软删进回收站）、`POST /api/library/:id/restore`、`GET /api/library/categories`、`GET /api/library/updates`（按作品分组追更）、`POST /api/library/updates/check`
  - **阅读与页流**：`GET /api/reader/:book_id/chapters`、`GET /api/reader/:book_id/pages`、`GET /api/reader/page/:book_id/:page_idx`（二进制原图流，支持 `max_w` 缩略图、强 `ETag` 与内存预算控制）、`PUT /api/reader/:book_id/progress`（精确记录章节 + 稳定页 ID + 页内锚点 + 重读语义）、`GET/PUT /api/reader/prefs`（四级继承链解析与覆写）、`GET/POST/DELETE /api/reader/bookmarks`
  - **统一多源**：`GET /api/sources`、`GET /api/sources/repos`、`POST /api/sources/repos`、`POST /api/sources/install`、`DELETE /api/sources/:id`、`POST /api/sources/suwayomi/servers`、`POST /api/sources/js/import`、`GET /api/sources/:id/listings`、`GET /api/sources/:id/filters`、`POST /api/sources/:id/browse`、`POST /api/sources/search/global`（带 `generation` 守卫的并发全源搜索）、`GET /api/sources/:id/manga`、`GET /api/sources/:id/chapters`、`GET /api/sources/:id/pages`、`GET /api/sources/proxy-image`、`POST /api/sources/cookies`（接收 iOS 过盾 WebView 回传 Cookie）、`POST /api/sources/migrate/preview`、`POST /api/sources/migrate/apply`
  - **下载与存储**：`GET /api/downloads`、`POST /api/downloads/enqueue`、`POST /api/downloads/:id/pause|resume|retry|prioritize`、`DELETE /api/downloads/:id`、`GET /api/storage/breakdown`、`POST /api/storage/clean-cache`
  - **多模态翻译**：`GET/PUT /api/translate/config`、`POST /api/translate/test`、`POST /api/translate/page`、`POST /api/translate/prefetch`、`GET /api/translate/cache/:page_hash`、`PUT /api/translate/bubble/:page_hash/:bubble_id`（气泡译文微调）、`GET/PUT /api/translate/glossary/:work_id`、`GET /api/translate/stats`
  - **备份与追踪**：`POST /api/backup/export`、`POST /api/backup/preview`、`POST /api/backup/restore`、`GET/PUT /api/trackers`

---

## 六、Apple Books 级 iPad 生产前端（`rust-reader/web-ui/`）与原生 `WKWebView` 壳

### 6.1 视觉与交互设计纪律（彻底零物理书脊）
- **4 套 Apple Books 级调校主题**：纯净白（`#FFFFFF` / 墨黑 `#1C1C1E`）、暖纸白（`#FAF7F2` / 深棕墨 `#2C2621`）、柔灰（`#F2F2F5`）、真 OLED 纯黑（`#000000` / 柔白 `#EBEBF0`）；昼夜临时切换不覆盖原日间选择（根治 E22）。
- **导航与信息架构（iPad Air 5 820×1180 竖屏 & 1180×820 横屏 & 分屏自适应）**：
  - 4 个极清净顶层入口：**书库**（网格/列表，顶部大“继续阅读”Hero 卡 + 分类筛选 + 回收站）、**追更**（按作品分组、源故障清晰标红）、**探索**（三大生态统一书源市场、全局并发搜索、动态筛选）、**设置**（主题、四级阅读预设、多模态翻译配置、存储明细、备份恢复、追踪）。
  - 竖屏底部悬浮 Apple Books 玻璃胶囊栏；横屏自适应优雅侧栏/宽屏双栏详情。
- **极致阅读器体验**：
  - 三套一键预设：**日漫（RTL + 智能跨页双页 + 偏移校正）**、**条漫（连续纵向虚拟滚动 + 智能大图回收）**、**美漫（LTR + 可选缩放与安全裁边）**。
  - 虚拟窗口内存控管：任何时刻仅保留当前页前后 ±3 页的解码 `ImageBitmap` / `<img>`，滚动离开自动释放，保证 2700×3494 高清漫画连读 60 分钟不爆内存（根治 E03）。
  - **沉浸式翻译叠层**：
    - 顶栏一键盲切：**「原图」｜「译文」｜「双语」**（外接键盘快捷键 `T` 切换）。
    - 「译文」模式：在归一化气泡框上以平滑柔边自适应底色覆写，根据 `direction` 自动支持地道日漫竖排（`writing-mode: vertical-rl`）或清晰横排，动态匹配字号防止文字溢出或重叠。
    - 「双语」/ 点击任意气泡：不遮挡主画面的悬浮玻璃气泡卡片，展示原文、译文、词句注释、一键「微调译文」与「锁定到本书术语表」。
    - 阅读器侧抽屉集成「章节目录」「整章缩略图一览」「书签摘录」「本书术语表与批量翻译」。

### 6.2 iPad 原生 `WKWebView` 壳与 JS↔Swift Bridge
- Swift 启动流程：`AppDelegate` → 后台线程调 Rust `yejian_server_start(app_support_path, &port, &token)` → 主窗口加载 `http://127.0.0.1:<port>/?token=<token>`。
- 原生能力全部通过 `window.webkit.messageHandlers.yejianNative` 暴露（Windows 调试模式优雅降级为浏览器原生等效操作）：
  - `pickFiles(mode)` → 原生 `UIDocumentPickerViewController`（多选 CBZ/CBR/CBT/ZIP/JS 源/备份）
  - `shareFile(path)` → 原生 `UIActivityViewController`（导出备份或单页原图）
  - `openWebVerify(url, userAgent, sourceId)` → 独立全屏模态 `WKWebView` 过盾/登录，完成后提取全部 Cookie 直接调 Rust `/api/sources/cookies` 写入共用 Cookie JAR！
  - `setKeepAwake(bool)` → `UIApplication.shared.isIdleTimerDisabled`
  - `setStatusBarHidden(bool)` → 阅读器沉浸隐藏状态栏
  - `haptic(style)` → `UIImpactFeedbackGenerator` 轻触感反馈
  - `getAppIcon()` / `setAppIcon({ id })` → 读取或更换本机应用图标，返回 `{ id, supported }`。`Cosmos` 对应系统主图标，选择不写入共享书库。仅在用户确认后调用换图，夜读只切换界面图稿。

---

## 七、质量红线与独立证伪验收体系

1. **构建与单测铁律**：始终 `cargo -j 1`；同一时刻仅运行一个重构建/测试任务；新增每个 crate 必须有完整单元测试与 Mock 集成测试（`cargo test -p yejian-core -p yejian-sources -p yejian-translator -p yejian-server -j 1 -- --test-threads=1` 全绿）。
2. **真后端联调证伪**：前端绝不仅靠假数据验真 —— 由独立证伪 Agent（`falsifier`）拉起真实的 `yejian-server` 进程（注入真实 CBZ 测试卷、本地 Mock Suwayomi Server、本地测试 JS 源、本地 Mock VLM Server），用 Playwright 在 `820×1180`（iPad 竖屏）、`1180×820`（iPad 横屏）、`375×1180`（iPad 1/3 分屏）三套真实视口下跑完：导入 → 阅读/翻页/双页偏移/条漫滚屏锚点恢复 → 三生态搜书与换源 → AI 气泡翻译/双语切换/编辑保存/缓存命中 → 软删与恢复 → 截图逐张视觉审查。
3. **不越权原则**：不动 `app/` 冻结目录、不动 `artifacts/` 历史交付产物、不删用户真实数据目录、未获授权不推送公开仓库。
