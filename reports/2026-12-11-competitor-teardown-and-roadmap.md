# 页间（Yejian）· 全品类同类型产品深度拆解与终极吸收/取舍决策书

> 调研与决策日期：2026-12-11  
> 调研范围：25+ 款 2025–2026 活跃/经典同类产品（覆盖 iPad/iOS 原生漫画器、商业漫画平台、Android 开源 Mihon 系全家桶、自建漫画服务器、桌面专业看图器、AI 漫画翻译与日语阅读学习工具）  
> 基线对照：页间 v6.8 已提交 + v6.9 工作区未提交改动（分支 `work/v6-books-reader`）  
> 核心灵魂：**面向 iPad（Air 5 主力）的 Apple Books 级极简静谧、零臃肿依赖（纯 Rust 内核 + 原生 `WKWebView`）、全生态多源统一、世界级无损 AI 翻译的终极私人漫画书房**

---

## 一、全品类 25+ 竞品逐一拆解（界面 / 核心能力 / 独家巧思 / 真实踩坑）

### A. iPad / iOS 原生与商业漫画阅读器（12 款）

| 产品（2025–2026 状态） | 界面与交互招牌 | 独家杀手级亮点 | 真实痛点与避坑点 |
|---|---|---|---|
| **Panels** (`v3.13.14`, 4.79★) | 极强 iPadOS 原生感、半透明毛玻璃浮层、可自定义系列封面/目录色调、年度阅读回顾动效 | **去网点摩尔纹（Reduce Moiré）**、命名阅读预设、原生 OPDS/Komga/Kavita/SMB/外接硬盘直读、Live Text、Guided View 分镜 | 内存占用偏高、锁屏/切后台重置缩放状态、iCloud 文件夹断联、按大版本买断引发困惑、连读下一卷至今缺位 |
| **Chunky Comic Reader** (`v2.5.10`, 已停更 6 年) | 极致极简、几乎零学习成本的阅读画布、按文件名自动聚堆 | **低清扫图实时智能锐化/放大**、后台边读边下 NAS 后续卷、白名单式反向家长锁、框选局部截屏分享 | 停更腐坏（仍需不安全 SMBv1、无深色模式、部分 NAS 会把原文件**移走**而非复制） |
| **Apple Books** (`iPadOS 18/26 v8.17`) | **静谧美学标杆**：克制留白、纯净白/暖纸/柔灰/真黑四色、轻盈底部胶囊控制、流畅阅读目标环 | 极低视觉噪音、自然的分屏/台前调度自适应、克制的层次阴影与发丝边框 | 固定版式/漫画体验糟糕、商店页喧宾夺主、部分高频阅读按钮藏太深 |
| **Aidoku** (`v0.9.1`, 开源) | iOS 生态最克制原生的 SwiftUI 漫画器；**顶部明确的无痕提示细条**；毛玻璃进度滑块 | **自动页缘背景色匹配**、**禁用双击缩放（0ms 瞬发单点翻页）**、**翻页自动隐藏 HUD**、Apple Pencil Pro 捏合控制、原生 Live Text + 离线 Yomitan 词典、内置 Komga/Kavita/Suwayomi | 仅支持侧载/TestFlight、iCloud 同步错乱、条漫偶发爆内存 |
| **Tachimanga** (`v5.5`, 4.76★) | iPadOS 26 玻璃质感、可自定义阅读顶栏、按作品+按日折叠追更、年度热力图 | **双页中缝间距滑块**、**自动阅读睡前定时关闭（Sleep Timer）**、按标签自动识别条漫、翻页与条漫独立热区配置、禁止意外分享隐私开关、渐进流式解码 | 对开源 Mihon 生态叠加订阅墙与免费版广告、Cloudflare 过盾易失效 |
| **Paperback** (`v0.8.11` 停滞 / `0.9` 长期测试) | 干净的 iOS 原生轮播与 Komga 入口 | 模块化 TS/JS 源脚本架构 | 商店版长期不更新、空状态引导极差（零源状态下搜索报 `Syncing 0 of 0`） |
| **Suwatte** (开源，更新趋缓) | 精致 SwiftUI 详情页头与阅读状态徽标 | **条漫像素级断点恢复**、章节内精确分镜书签、四级阅读预设继承 | iCloud 同步因崩溃被禁用、iPadOS 偶发强制双页 Bug |
| **YACReader** (`iOS v3.43 / Desktop v10.5`, 4.82★) | 封面优先的全屏画廊、重做后的 ComicInfo 元数据卡 | **双页中缝折痕阴影（Center Fold Shadow）**、**缺失卷灰影占位追踪（Missing-Issue Ghost）**、iOS 18 离线气泡颜色匹配翻译、`.cbl` 阅读清单导入导出 | 脱离桌面端服务时本地批量导书繁琐、界面偏工具箱风 |
| **Kindle / ComiXology** (`v7.72`) | **Page Flip 缩略图浏览 + 角落原页锚点一键回跳**、X-Ray 人物词典抽屉 | 剧情回调回跳体验极佳、分镜导览前后保留整页构图节奏 | 合并后毁掉 DRM-Free 备份、小说与漫画混杂、2026 年移除应用内旋屏锁定遭猛批 |
| **Shonen Jump / MANGA Plus** | 干净的双页跨页拼接、章节末页上拉/二次轻触丝滑进下一话 | 零打断连续追更手感、清晰的更新倒计时 | MANGA Plus 切后台黑屏烧掉首次免费阅读次数、丢阅读进度 |
| **Piccoma** (`v8.8.0`) | **SMARTOON 无缝条漫拼接基准**（零白缝、极轻章节分隔带） | 连续长条漫沉浸感拉满 | 恶意切碎章节卖等待券、手机拉宽适配 iPad 敷衍、强塞动画/社区页签 |
| **哔哩哔哩漫画 / 拷贝漫画** | **高能进度条（进度条标注节点）**、iPad 横屏适配、AI 超分开关 | 进度条可视化锚点直觉极强、一键超分改善压缩老图 | 哔哩哔哩退出逻辑反人类、已购离线缓存莫名失效、弹幕/社区/金币噪音重；拷贝漫画开屏广告泛滥 |

### B. Android 开源全家桶与自建漫画服务器（10 款）

| 产品（2025–2026 状态） | 界面与交互招牌 | 独家杀手级亮点 | 真实痛点与避坑点 |
|---|---|---|---|
| **Mihon** (`v0.20.x`) | 开源社区事实标准；全局无痕开关；8 大追踪器 | **本地 `ComicInfo.xml` 读取**、跳过重复/过滤章节、`.tachibk` 备份、超大书库性能优化 | 书库封面角标过多、设置项过深 |
| **TachiyomiSY** (`v1.13.2`) | 极致元数据增强与动态分组 | **收藏搜索（Saved Searches）**、多源合并条目、按标签/作者动态分组、相关作品推荐 | 界面复杂度过高、N 源硬合并带来进度与迁移灾难、夹带特定成人站特化逻辑 |
| **TachiyomiJ2K / Yōkai** (`v1.10.2`) | **详情页封面提取动态主色**、统一最近动态流、单手展开详情栏 | **竖屏宽跨页自动拆成两半（右→左/左→右）**、屏蔽指定汉化组（`excluded_scanlators`）、批量换源、本地 `ComicInfo.xml` 章节解析 | 瀑布流/手风琴分类在 iPad 上破坏节奏与横向空间 |
| **Komikku** (`v1.14.2`, 最活跃) | 封面动态主色、清晰更新异常分流 | **8点+4列条纹环境页缘底色匹配（含上下双色渐变）**、**4 规则智能追更频率预测（削减 70–90% 无效请求与过盾）**、偏好汉化组、双源自动更新同步 | 封面叠 5~6 个角标/沙漏变成“炒股软件”、永久 5 标签栏臃肿、上百个底层设置项 |
| **Kotatsu** (2025 末因版权压力停更) | 极清爽的平板阅读器、零扩展门槛 | **一键全局无痕模式**、内置阅读时长统计、相关推荐、色彩滤镜 | 硬编码内置上千抓取器直接招致法律下架与长期解析债 |
| **Mangayomi / Venera** | 跨平台多生态源、可点击标签深度发现 | JS/Dart 扩展源、本地归档标签化管理 | 强行把动漫视频/轻小说/漫画揉进一个 App 稀释阅读器打磨深度 |
| **Komga** (`v1.30.3`) | 现代简洁自建漫画库标杆、清晰 Series vs One-Shot | **完整 `ComicInfo.xml` 解析与编辑**、**OPDS 1.2 + OPDS-PSE 按页直读流 + OPDS 2.0 JSON**、跨系列阅读清单（Read Lists / `.cbl`） | 仅做服务端，无原生 iPad 离线阅读与 AI 翻译 |
| **Kavita** (`v0.9.1`) | 极速仪表盘 + 左侧自定义智能筛选书架 | **Smart Filters 动态保存查询**、深度 `ComicInfo.xml`（`LocalizedSeries`/`SeriesGroup`/`StoryArc`）、OPDS-PSE | 同为服务端定位 |
| **LANraragi** (`v0.9.82`) | 命名空间标签引擎（`artist:`/`parody:`）、单本合集（Tankoubon） | 动态谓词分类、极速跨归档切书、OPDS + OpenAPI | 偏重同人单本、UI 偏极客风 |
| **Suwayomi-WebUI** (`v20260929`) | 现代 Web 端 Mihon 管理界面 | 批量换源安全守卫（跳过过旧/缺章源）、保存封面动态主题、模糊搜索+可删搜索历史 | 依赖常驻后端，移动端离线与手势弱 |

### C. 桌面专业看图器与 AI 漫画翻译工具（8 款）

| 产品（2025–2026 状态） | 界面与交互招牌 | 独家杀手级亮点 | 真实痛点与避坑点 |
|---|---|---|---|
| **NeeView** (`v46.3`) | **拖动底部进度条时自动浮现缩略图胶片条（松手隐身）** | **多效果叠加预设（Effect Profiles + Unsharp Mask 锐化）**、放大镜、前进/后退浏览历史栈 | 400+ 设置项令普通用户窒息、无跨设备同步 |
| **OpenComic** (`v2.0.1`) | 偏苹果风极简桌面 UI、**设置页内置即时搜索框** | **条漫百分比左右留白与页间距控制**、双页中缝分离、多插值核、SMB/WebDAV/OPDS | Electron 内存与开大 CBZ 慢、条漫缩放出现 1px 白缝 |
| **CDisplayEx** (`v1.10.33`) | 极速预读、零延迟翻页 | 可逆锐化/色阶/裁边、流畅过渡语法 | Win32 复古界面、历史捆绑包口碑拖累 |
| **BandiView (`v8.06`) / MangaMeeya** | 极速智能双页 | **缩放至“适应窗口”时的磁吸停顿（Zoom Detent）**、**末页二次按键跳过回弹直进下一话**、竖屏宽页拆半、锐化 | BandiView 把条漫/HDR/去广告锁进收费 Pro；MangaMeeya 早已停更 |
| **Torii (`v2.25.13`) / MangaLens / Ichigo** | **MangaLens 按住/拖拽拉帘透视原图**、Torii 3 层上下文可视化 | **按住 0ms 透视原图**、**喊叫/耳语差异化气泡排版**、合并被拆碎的气泡框、长条漫 Strip Map | Torii 即使 BYOK 仍按张收积分；破坏性修补涂抹破坏网点；Ichigo 封闭订阅制 |
| **Cotrans / `manga-image-translator` / `koharu-rs`** | 模块化检测→OCR→修补→LLM 管线；Rust 浪潮兴起 | 社区验证纯 Rust 方向正确 | Python/PyTorch/CUDA/ONNX 依赖地狱、破坏性像素烧录无法双语对照 |
| **BallonsTranslator** (`v1.5.26`) | `O` 键瞬切原图/译文 | **LLM Token 预算与 Prompt-Cache 前缀缓存省费透明度**、贴合气泡轮廓排版 | 40 个按钮的修图工坊 UI、显卡依赖崩溃、修补灰影残留 |
| **Mokuro (`v0.2.5`) + `mokuro-reader` (`v1.11.0`)** | **100% 不碰原图、在气泡上叠加透明可选中原文 DOM 层** | **日语学习神器**：直接唤起系统词典 / Yomitan 划词查词、自适应阅读速度计时、杂志印刷质感滤镜 | 必须先在电脑上跑 Python GPU 离线预处理，无法在 iPad 上即开即读 |

---

## 二、铁血取舍裁决：哪里必须抄，哪里坚决不抄

### ✅ 决定「吸收并升级落地」的 14 项王牌精华（页间 v6.9 收口 + v7.0 大满贯）

1. **动态页缘环境色自适应**（Komikku 8点+4列算法 + Aidoku v0.8）：让黑底回忆页、暖纸单行本、彩页边缘自然融进 iPad 屏幕，告别生硬黑边/白边；OLED 夜间自动亮度钳制。
2. **竖屏/分屏宽跨页智能拆页（零额外内存）**（Yōkai + BandiView + MangaMeeya）：在 iPad 竖屏/1/3 分屏单页模式下，自动将 `w/h > 1.25`（或 `ComicInfo.xml` 标记 `DoublePage`）的双页宽跨页无损虚拟拆成「右半→左半」（日漫 RTL）或「左半→右半」（美漫 LTR），严守 E20 页码一致，支持一键看完整跨页。
3. **双页中缝折痕阴影 + 间距微调 + 自动隐藏进度条缩略图预览 + 进度条书签刻度**（YACReader + Tachimanga + NeeView + 哔哩哔哩高能进度条）：拖动滑块即浮现缩略图（松手零占用），进度条上以极细琥珀刻度标出书签/名场面。
4. **阅读器操控微手感四连击**（Aidoku v0.8.2/3 + BandiView v8.06 + Tachimanga v5.2）：翻页自动收起 HUD、可选「禁用双击缩放（0ms 瞬发单点翻页）」、末页二次轻触/按键直接进下一话、免手自动阅读新增 **10/20/30 分钟睡前定时关闭**。
5. **高清线稿锐化（零内存 SVG Unsharp Mask）+ 3 套光学预设 + 条漫居中宽度与无白缝间距**（NeeView + Panels + OpenComic v2.0.1）：拯救低清老漫扫图；条漫模式专属内容宽度（`60%–100%`）与 `0px` 无缝拼接（严守 E21 不泄露到翻页模式）。
6. **按住「X 光透视原图」（0ms 瞬切）+ 单气泡显原图开关**（MangaLens + BallonsTranslator）：长按已译气泡（180ms，与画布 420ms 放大镜严格分层）或按住 `Space` 键瞬间淡出译文直看原画，松手回弹。
7. **拟声词（SFX）三态控制 + 译文字号实时微调（`80%–140%`）+ 情绪差异化排版**（MangaLens）：支持「浮签不遮画（推荐）｜覆写译文｜隐藏拟声词」，实时缩放字号零 API 重调，`shout`/`whisper`/`thought` 细腻区分字重与样式。
8. **零配置「划词学习模式」（超越 Mokuro！）**（Mokuro + Aidoku v0.9）：直接复用 VLM 返回的 `{ box_2d, original, direction }`，零 Python 预处理、零本地模型，在未遮挡原画上铺设透明可选中竖排/横排原文字层，iPadOS 长按即唤系统大辞林/英汉词典，桌面原生兼容 Yomitan！
9. **批量预译前「Token 与费用预估卡」**（BallonsTranslator）：扣除已缓存页数，清晰估算 Token 用量、参考费用与术语表前缀缓存省费比例，支持「预译下 10 页 / 翻译整章」。
10. **完整 `ComicInfo.xml` 本地元数据引擎（纯 Rust 零新依赖）**（Komga + Kavita + Mihon + Yōkai）：自动解析 CBZ/ZIP/CBR/TAR/文件夹中的 `ComicInfo.xml`，提取作者/简介/标签/系列组/自动 RTL 方向/One-Shot 与 Webtoon 识别，以及 `<Pages>` 的真封面、宽跨页标记与卷内书签目录。
11. **全局「无痕阅读模式」（全栈真隔离）**（Kotatsu + Mihon + Aidoku v0.8）：Rust 后端 `AppState` 级拦截进度/历史/心流统计/Tracker 写入，顶栏显示极克制无痕提示细条，书库与 `⌘K` 一键开关。
12. **详情页「封面主色微光氛围」**（Yōkai + Komikku + Apple Music）：对封面 32×32 离屏提取主色并严格钳制饱和度（`S ≤ 42%`）与 WCAG 对比度，仅做详情头部极轻径向光晕，绝不污染全局主题。
13. **汉化组筛选与自动跳过同话重复章节 + 探索收藏搜索 + 设置页即时搜索**（Mihon + Komikku + TachiyomiSY + OpenComic v2.0.1）：告别同话看三遍与重复下载，常用跨源检索一键收藏，设置项毫秒直达。
14. **直连自建漫画库：OPDS 1.2 / 2.0 (+ OPDS-PSE) 与 Komga / Kavita 生态接入**（Panels + Aidoku + Komga + Kavita）：在 `yejian-sources` 新增纯 Rust `opds.rs` 适配器（零新增依赖），页间正式进化为 **四大全生态（Aidoku + Mihon/Suwayomi + JS 扩展源 + OPDS/Komga/Kavita 自建书库）**！

### ❌ 决定「坚决拒绝」的 10 条反模式红线

1. **拒绝书库封面“角标沙拉”**（Komikku/SY）：绝不在封面上叠 5~6 个角标/语言旗/沙漏/源图标；封面保持 Apple Books 式干净呼吸感（最多 1 条细进度条或单枚未读点）。
2. **拒绝 40 按钮修图工坊与 150 项设置迷宫**（BallonsTranslator / NeeView / Komikku）：保持阅读器主视口至多 3–4 个克制入口，高频调节收进 `Aa` / `译` 面板，用设置搜索代替 12 层子菜单。
3. **拒绝 Python / PyTorch / ONNX / CUDA 重型依赖**（MIT / BT / Mokuro）：坚持纯 Rust + WebView + BYOK 多模态大模型，iPad IPA 轻量零折腾。
4. **拒绝破坏性像素涂抹烧录**（Torii / MIT / BT）：始终以无损 DOM/SVG 叠层 + 柔边采样底色为第一公民，100% 保护原画与双语/划词能力。
5. **拒绝把动漫/轻小说/社区弹幕/商城塞进漫画书房**（Mangayomi / Piccoma / 哔哩哔哩 / Kindle）：守住 4 顶层标签（书库 / 追更 / 探索 / 设置）的纯净专注。
6. **拒绝硬编码内置上千抓取器**（Kotatsu 版权下架教训）：坚持干净的运行时协议适配（Aidoku `.aix` / Suwayomi / QuickJS / OPDS），把源生态与软件本体彻底解耦。
7. **拒绝破坏性移走用户原始文件**（Chunky NAS 灾难）：永远不移动或篡改用户原始归档。
8. **拒绝无上限 N 源硬合并矩阵**（TachiyomiSY）：避免进度冲突与备份腐坏，以「无损换源 + 跨源去重聚合 + 同话汉化组筛选」解决核心需求。
9. **拒绝剥离旋屏/记忆状态或隐藏后仍暗中生效的幽灵设置（E21）**：按模式清晰隔离条漫/双页/竖屏拆页开关，切后台不丢缩放与页内位置。
10. **拒绝对 BYOK 用户二次抽成或插入开屏/信息流广告**（Torii / BandiView / CopyManga / Tachimanga）。

---

## 三、分批落地执行路线（v6.9 收口 → v7.0 全面进化）

- **Batch 0（收口）**：修复工作区未提交 v6.9 中 `updates.js` 语法闭合缺陷，确认 `library-history.js`、`library-moments.js`、`reader-focus.js`、`discover.js` 全量语法与交互无瑕。
- **Batch 1（Rust 后端核心升级）**：
  - `crates/reader-core/src/comicinfo.rs`：纯 Rust 零新依赖 `ComicInfo.xml` 解析器 + 单测。
  - `crates/source-engine/src/unified/opds.rs`：OPDS 1.2 / OPDS-PSE / OPDS 2.0 / Komga / Kavita 自建库统一适配器 + 本地 Mock HTTP Server 单测，接入 `UnifiedSourceHub`。
  - `crates/yejian-server`：全栈「无痕阅读模式」（`GET/POST /api/system/incognito` + 进度写入真拦截）、`GET /api/reader/:book_id/comicinfo`、OPDS 服务器增删管理路由（`GET/POST/DELETE /api/sources/opds/servers`）+ 集成测试。
- **Batch 2（阅读器光学与沉浸巅峰，前端模块化）**：
  - 新建 `reader-ambient.js`：Komikku 算法页缘环境色自适应 + 竖屏宽跨页虚拟拆页控制器 + 自动隐藏缩略图预览与进度条书签刻度。
  - 升级 `reader-enhance.js`：SVG Unsharp Mask 线稿锐化 + 3 套光学预设（原画 / 清晰线稿 / 深夜护眼）。
  - 升级 `reader-autoread.js`：10/20/30 分钟睡前定时关闭（Sleep Timer）。
  - 升级 `reader.js` / `reader.css`：双页书脊折痕阴影与间距、翻页自动隐藏 HUD、禁用双击缩放（0ms 瞬发单点翻页）、末页二次触控直进下一话、条漫宽度/无缝间距控制、读取 `ComicInfo.xml` 自动匹配 RTL/宽跨页/卷内书签。
- **Batch 3（世界级 AI 翻译与 Mokuro 划词巅峰，前端模块化）**：
  - 升级 `translate-overlay.js` / `translate-layout.js` / `translate.css`：按住 0ms X 光透视原图（180ms 气泡长按 + `Space` 键）、单气泡显原图切换、SFX 三态控制（浮签/覆写/隐藏）、全局字号实时微调（`80%–140%`）与喊叫/耳语差异化排版、零配置 **Mokuro 划词学习模式**、批量预译前 **Token 与费用预估确认卡**。
- **Batch 4（书库美学、无痕模式、汉化组过滤、收藏搜索与 OPDS 接入，前端模块化）**：
  - 升级 `app.js` / `api.js` / `state.js` / `command-palette.js` / `shell.css`：全局无痕阅读状态同步、顶栏静谧无痕细条、`⌘K` 一键切换无痕模式。
  - 升级 `detail.js`：封面提取克制动态主色微光、`ComicInfo.xml` 元数据展示、汉化组偏好/屏蔽与自动跳过同话重复章节。
  - 升级 `discover.js`：探索页「收藏搜索」胶囊 + OPDS / Komga / Kavita 自建书库直连管理 UI。
  - 升级 `settings.js`：设置页顶部实时关键词搜索过滤。
- **Batch 5（串行全量构建测试 + 独立证伪验收闭环）**：
  - 严格 `cargo test --offline -j 1 -- --test-threads=1` 全工作区单测 + `cargo build --offline -j 1 -p yejian-server --bin yejian-desktop`。
  - 派遣独立证伪 Agent 拉起真实 `yejian-desktop.exe` + Mock OPDS/Komga + Mock VLM + 真 CBZ（含 `ComicInfo.xml` 与宽跨页图），在 iPad 竖屏 `820×1180`、横屏 `1180×820`、分屏 `375×1180` 执行全链路真实 Chrome CDP 端到端测试与截图视觉审阅，直到 0 P0 / 0 P1 `PASS`！
