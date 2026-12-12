# 页间（Yejian）v8.0 独立证伪验收报告

- **验收角色**：独立证伪验收官（Independent Falsifier，Thread #11）
- **验收日期**：2026-12-12（UTC+8）
- **目标仓库与分支**：`D:/Documents/aidoku` · `work/v6-books-reader`
- **被测真实编译产物**：`D:/Documents/aidoku/rust-reader/target/debug/yejian-desktop.exe`（配 `--ui-dir D:/Documents/aidoku/rust-reader/web-ui`）
- **浏览器引擎**：真实 Headless Chrome（`C:/Program Files/Google/Chrome/Application/chrome.exe`）原生 CDP（Node v24.22.3 原生 WebSocket，从零独立编写测试套件位于 `%TEMP%/yejian-v80-falsifier/`，未复用任何开发侧自检脚本）
- **数据隔离**：使用两个独立隔离实例（端口 `18871` 满书架 18 本 CBZ、`18872` 空书库），零触碰 `preview/data/` 与 `artifacts/`，零修改任何产品源码，验收结束后全部服务与 Chrome 进程已终止并核实无残留。

> **【Round 2 独立复验更新 · 2026-12-12 17:30】**：全部 4 项 P1 + 3 项 P2 修复已通过真 `yejian-desktop.exe` + Headless Chrome CDP 全量复验与肉眼真图重审，**零回归、零阻塞 → 最终判决升级为 `PASS`（34 / 34 核心检查项全通过）**。详见文末 [第六节：Round 2 独立复验结论](#六round-2-独立复验结论最终-pass)。

---

## 一、Round 1 判决（历史存档）

> ## **FAIL（未通过 · 存在 4 项阻塞级 P1 缺陷，0 项 P0 缺陷，3 项 P2 建议）**

- **核心检查项通过数**：**25 / 29 通过**（4 项 FAIL 精确对应下方 4 项 P1 缺陷）
- **静态与编译检查**：JS `node --check` **32/32** 通过；CSS 括号平衡 **11/11** 通过；Swift `swiftc -frontend -parse` **2/2** 通过（`HapticBridge.swift`、`MainViewController.swift`）且 `project.pbxproj` 目标注册无误。
- **运行时稳定性**：全流程 **0** 未预期 `console.error`、**0** `pageerror`，满书架与空书库 3 视口 × 双主题 **100% 零横向溢出**。

### 核心亮点与总体肉眼观感评语
v8.0 的核心视觉升级与底层交互基础设施质量相当扎实，多项 P0 修复经像素级与肉眼复核完全过关：
- **Ambient Glow（P0-3）**：彻底根治白封面 OLED 灰雾洗卡！《白》详情页与书库继续阅读卡在 OLED 下背景沉静如墨（上缘均值亮度 24.9–26.9，`alphaDark = 0.113`），文字对比度高达 **12.92–13.41:1**；《紅》呈暗绯红晕、《霓虹脉冲》呈幽蓝冷光，不同封面氛围色真实区分且高级克制。
- **OLED 阅读器衬底（P0-1）**：纯白页《白》在 OLED 阅读器下左右衬底稳压深炭黑 `rgb(34, 34, 33)`（左右 15,050 个采样像素 `maxLum = 33.9`），彻底告别“开手电”刺眼白边。
- **系列归并（P0-2）与标签去重（P0-5）**：日文《ルナの海 第1–4巻》、中文《终末食堂 第一–三卷》、英文《星尘修理店 Vol.1–2》精准归并为 3 张 2D 扇形系列卡，9 本单本零误合并；详情页标签（含 ComicInfo `genre + tags` 重复项）完全去重。
- **Hero 双向 FLIP、全节点 Haptics、追更手绘花环、下载环冷启动**：前向/反向 22 帧真实位移缩放、`reduced-motion` 干净跳过；纯 `yejianHaptic` 通道下 8/8 核心触觉节点（导航/分段/收藏与详情取消/书签/庆祝/Sheet 落档与关闭/CDP 500 错误 Toast）全部精确发出与 `HapticBridge.swift` 兼容的 `{ style }` 消息；追更手绘桂冠花环在暖纸与 OLED 下线条优雅居中；下载进度环冷启动首帧即精确呈现 `65% / 42%` 无 0% 闪烁。

**但肉眼审图与独立压测暴露出 4 项不可忽略的阻塞级 P1 视觉/交互缺陷**（均已定位到精确源码行号与实拍图铁证），必须修复后再复验。

---

## 二、缺陷分级清单（P0 / P1 / P2）

### P0 缺陷（0 项）
无。原 v8.0 体检列出的 5 项 P0 除 P0-4 衍生出角标遮挡（列为 P1-2）外，本体功能与像素表现均已闭环。

---

### P1 阻塞缺陷（4 项 → 导致整轮 FAIL）

#### P1-1：窄屏 `375×1180` 问候头/继续阅读收起态 `.hero-resume.is-collapsed` 按钮折行，胶囊条撑爆为 103px 畸形大块
- **触发条件**：在 `375×1180` 窄屏（暖纸与 OLED 双主题均复现）下滑书库页面超过 `72px` 触发 `.hero-resume.is-collapsed`。
- **实拍与实测证据**：
  - 截图：`%TEMP%/yejian-v80-falsifier/shots/09-collapsed-375x1180-warm.png`、`11-collapsed-375x1180-oled.png`。
  - 实测：`820×1180` 与 `1180×820` 收起高度为 `60px`（单行精致胶囊条），而 `375×1180` 收起高度膨胀至 **`103px`**，黑色「继续阅读」主按钮直接折行掉到第二行左侧，不仅破坏单行胶囊形态，还直接截断遮压下方智能书单胶囊。
- **源码根因**：`rust-reader/web-ui/css/library.css:128–132` 在 `@media (max-width: 680px)` 下给 `.hero-actions` 写了 `grid-column: 1 / -1;`；而 `rust-reader/web-ui/css/v8-polish.css:174–188` 的收起态样式只重设了 `grid-template-columns: 30px minmax(0, 1fr) auto;`，**漏掉覆盖 `.hero-resume.is-collapsed .hero-actions { grid-column: auto; }`**。
- **修复建议**：在 `v8-polish.css` 的 `.hero-resume.is-collapsed .hero-actions`（含 `@media (max-width: 680px)` 规则）中显式增加 `grid-column: auto; justify-content: flex-end;`。

#### P1-2：异形封面双层裱框 `.cover-fit-frame`（`z-index: 1`）盖死封面角标 `.book-cover-badge`
- **触发条件**：任意触发 `.cover-fit-adaptive` 的窄竖排封面（如《终末食堂》`660×1150`，ratio `0.574`）在书库网格（系列卡或单本卡）带有右上角角标时，在全视口（820/1180/375）× 双主题（暖纸/OLED）均 100% 复现。
- **实拍与实测证据**：
  - 截图：`01-lib-820x1180-warm.png`、`03-lib-820x1180-oled.png`、`06-collapsed-1180x820-warm.png`、`09-collapsed-375x1180-warm.png`、`25-hero-white-oled.png`。
  - 肉眼可见：《终末食堂》系列卡右上角黑色「共 3 卷」角标被封面主图严严实实盖住，「共 3」彻底消失只剩半个「卷」字；非分组单本态下《终末食堂 第一卷》的绿色「已读」角标与《第二卷》的「20%」角标同样被盖死，只漏出极小边缘。
- **源码根因**：`rust-reader/web-ui/css/v8-polish.css:37` 给 `.cover-fit-frame` 设置了 `z-index: 1;`，而 `rust-reader/web-ui/css/library.css:264` 的 `.book-cover-badge`（以及 `.book-select-dot`、底部 `.book-progress-bar`）均未设置 `z-index`（默认 `auto`），导致封面前景 UI 层全部被压在图片下方。
- **修复建议**：在 `library.css` 或 `v8-polish.css` 中将 `.book-cover-badge`、`.book-select-dot`、`.book-progress-bar` 等封面前景叠加元素统一设为 `z-index: 2`（或 `3`），保证永远浮于 `.cover-fit-frame` 之上。

#### P1-3：短小底部 Sheet 在窄屏（`375×1180`）仍被硬拉成 `760px` 巨型空盒子，白白浪费 136–310px
- **触发条件**：在 `375×1180`（`≤ 600px`）打开任何自然内容高度 `≤ 55vh`（`649px`）的短小 `is-sheet` 弹窗（如书库右上角 `···` 溢出菜单、2 卷《星尘修理店》系列弹窗）。
- **实拍与实测证据**：
  - 截图：`confirm-sheet-short-menu-375.png`、`30-sheet-short-375.png`。
  - 实测数据：
    - 书库 `···` 操作菜单（4 个选项）：`natH = 450px`，实际渲染 `renderedH = 760px`，**下方空出整整 `310px` 空白**（「取消」按钮孤悬底部）。
    - 2 卷《星尘修理店》系列弹窗：`natH = 624px`（`< 649px`），`hasSnap = false`，实际渲染 `renderedH = 760px`，**下方空出 `136px` 空白**。
  - 直接违背“短小确认/操作菜单不被强拉成 55vh 空盒子”的验收契约（甚至拉成了 `64vh = 760px`）。
- **源码根因**：`rust-reader/web-ui/css/base.css:778–783` 在 `@media (max-width: 600px)` 写死了 `.modal-backdrop.is-sheet .modal-panel { height: min(86vh, 760px); }`；`rust-reader/web-ui/js/motion.js:658–672` 的 `measureSnap()` 在测量出短小面板进入 `mode: 'natural'` 后，将 `panelEl.style.height` 还原为 `''`，导致 CSS 的固定 `760px` 高度立即重新接管。
- **修复建议**：将 `base.css:780` 改为 `height: auto; max-height: min(90vh, 820px);`，同时在 `motion.js` 的 `natural` 分支显式保持 `panelEl.style.height = 'auto'`，让短小 Sheet 严格贴合内容自然高度，长内容 Sheet 仍由 `measureSnap()` 接管 `peek/full` 两档吸附。

#### P1-4：问候头/继续阅读 Hero 收起吸顶在 `y ∈ (72px, ~200px)` 区间发生 Scroll Anchoring 高度坍塌回弹（滞回失效）
- **触发条件**：在 `820×1180 OLED`、`1180×820 暖纸/OLED` 下从页顶滚动到 `y = 140px`（已远超 `HERO_COLLAPSE_ENTER = 72px`）。
- **实测证据**：
  - `window.scrollTo(0, 140)` 后，`is-collapsed` 实测返回 `false`（复现于 `820×1180 OLED`、`1180×820 暖纸`、`1180×820 OLED`）；
  - 当进一步调用 `window.scrollTo(0, 360)` 时，触发 `is-collapsed = true`，同时实测 `window.scrollY` 被浏览器自动回拉至 **`202px`**（精确回弹 `360 - 202 = 158px`，与 Hero 展开态 `~218px` 收缩至收起态 `60px` 的高度差 `ΔH = 158px` 严丝合缝）。
- **源码根因**：`library.js:163–164` 滞回窗口仅 `72 - 24 = 48px`，远小于 Hero 自身原地收缩造成的文档流高度坍塌量 `ΔH ≈ 158px`，且页面未关闭 `overflow-anchor`。滚动刚过 `72px`（如 `140px`）触发收起 → 文档流骤缩 `158px` → Chrome Scroll Anchoring 补偿将 `scrollY` 拽回 `max(0, 140 - 158) = 0 < 24` → 次帧 `update()` 立即撤除 `is-collapsed`，形成滞回区间回弹/失效。
- **修复建议**：对书库主滚动容器关闭 `overflow-anchor: none;`，或更彻底地改为**固定占位容器 / 独立吸顶胶囊浮层**（收起时不改变文档流高度 `ΔH = 0`），彻底根治滚动跳动与临界震荡。

---

### P2 轻微美观/体验微调建议（3 项，不阻塞）

1. **P2-1（次入口 Haptics 漏收口）**：书架单本卡片更多菜单中的「取消收藏」（`rust-reader/web-ui/js/views/library.js:1515`）仍调用旧的 `bridge.haptic('light')` 而非 `haptic('light')`（实测纯 `yejianHaptic` 环境下 `styles = []`；详情页取消收藏已走 `haptic('light')` 通过）。建议全站把剩余 `bridge.haptic` 统一收敛到 `motion.js` 的 `haptic()` 或在 `bridge.haptic` 内优先转发 `yejianHaptic`。
2. **P2-2（长作者名卡片页数折行）**：`01/02/03/06` 截图中《放課後…》元信息行右下角「5 页」在 820/1180 下折成了两行「5 / 页」，建议增加 `white-space: nowrap; flex-shrink: 0;`。
3. **P2-3（局部细节体验微调）**：
   - 设置页无线传书卡片出现「仅本机回环 (127.0.0.1)」略偏工程术语，可润色为更自然的 C 端表达（如「仅限本机访问」）；
   - 读完庆祝圆章 `confirm-celeb-oled.png` 的白色副标题「白 · 读完啦」在纯白漫画页上依赖较轻的阴影，建议略加强深色柔底或 `text-shadow`；
   - 长内容 Sheet 点 grabber 切档时，`springTo` 收敛阈值（`|v| < 0.02 && |dx| < 0.15`）使面板视觉早已贴顶却需约 `664ms` 才写 `data-sheet-snap` 与触发 `haptic('light')`，建议适度放宽收敛阈值（如 `|v| < 0.5 && |dx| < 0.5`）减少 ~250ms 逻辑结算延迟。

---

## 三、全量证伪检查明细（25 / 29 通过）

| 序号 | 分组 | 检查项 | 结果 | 关键实测证据 / 截图 |
|---|---|---|---|---|
| 1 | 静态 | 全站 JS `node --check` | **PASS** | 32/32 文件零语法错误 |
| 2 | 静态 | 全站 CSS 括号配对检查 | **PASS** | 11/11 文件 `{ == }`、`minDepth === 0` |
| 3 | 静态 | iOS Swift `HapticBridge` / `MainViewController` / `project.pbxproj` | **PASS** | `swiftc 6.4.3 -frontend -parse` 双文件通过；`yejianHaptic` 注册与 `{ style }` 9 种枚举及 `Sources` build phase 完全对齐 |
| 4 | P0-1 | OLED 阅读器白页衬底（计算色 + 像素实测） | **PASS** | `stageBg = rgb(34, 34, 33)`，左右衬底 15,050 像素 `avgLum = maxLum = 33.9`；`26-reader-white-oled.png` 肉眼无白边开手电 |
| 5 | P0-2 | 日/中/英 18 本混合书库系列归并 | **PASS** | 精确归并 3 张 2D 扇形系列卡（ルナの海 4 卷 / 终末食堂 3 卷 / 星尘修理店 2 卷）+ 9 单本零误合并 |
| 6 | P0-3 | 白封面 vs 彩色封面详情页 Ambient Glow + 对比度 | **PASS** | RGB 真实区分：`紅 [182,49,40]` / `苔径 [56,98,68]` / `霓虹 [71,150,193]`；《白》OLED `lum=0.968, aDark=0.113, upperLum=26.9`；文字对比度 12.92–13.41:1（`18/22/23/24`） |
| 7 | P0-3 | 书库「继续阅读」卡白封面 OLED 无灰雾 | **PASS** | `title=白, lum=0.968, aDark=0.113, upperLum=24.9`；`25-hero-white-oled.png` 肉眼干净锐利 |
| 8 | P0-4 | 异形封面双层裱框（宽 0.80 / 窄 0.574 网格/列表/详情 + 标准零误触） | **FAIL (P1-2)** | DOM 命中率 100%（宽 2/2、窄 3/3、标准含 0.74 边界误触 0/13），列表与详情观感高级（`15/16/21`）；**但肉眼在网格态抓出 `.cover-fit-frame (z-index:1)` 盖死 `.book-cover-badge`（「共 3 卷」/「已读」/「20%」全被遮截）** |
| 9 | P0-5 | 详情页标签去重（含 ComicInfo `genre + tags` 重合） | **PASS** | `longtitle=[科幻,校园,长篇连载中]`、`shoku=[科幻,美食,末日]`、`hoshi=[奇幻,治愈,日常]` 零重复 |
| 10 | Hero FLIP | 前向飞跃（书架 → 详情） | **PASS** | `yejian:hero-flight (forward)` 触发，采得 22 帧 ghost 位移缩放 `(20,408.5,176.3×264.4) → (53,130.9,200×300)`，落位 `visibility: visible`、残余 ghost=0 |
| 11 | Hero FLIP | 反向飞跃（详情 → 书架） | **PASS** | `yejian:hero-flight (back)` 触发，采得 22 帧 ghost 位移缩放 `(53,113,200×300) → (20,526,176.3×264.4)`，落位可见、残余 ghost=0 |
| 12 | Hero FLIP | `prefers-reduced-motion: reduce` 跳过飞跃 | **PASS** | 前向/反向均 `events=0, ghosts=0, visibility=visible` |
| 13 | Haptics | 导航切换（纯 `yejianHaptic` 通道） | **PASS** | 收到 `[{"style":"light"}]` |
| 14 | Haptics | 分段胶囊切换（纯 `yejianHaptic` 通道） | **PASS** | 收到 `[{"style":"selection"}]` |
| 15 | Haptics | 收藏爆心（`medium`）与详情页取消收藏（`light`） | **PASS** | 详情页 `on=[{"style":"medium"}]`、`off=[{"style":"light"}]`（附 P2-1：书架溢出菜单取消收藏漏走 `bridge.haptic`） |
| 16 | Haptics | 阅读器书签添加（`light`） | **PASS** | 收到 `["success","light"]`（含书签缎带 `light`） |
| 17 | Haptics | 读完朱红圆章庆祝（`success`） | **PASS** | 收到 `["success"]` |
| 18 | Haptics | Sheet 落档（`light`）与下滑关闭（`soft`） | **PASS** | 切档落定发出 `light`（664ms/645ms），下滑关闭发出 `soft` |
| 19 | Haptics | CDP 拦截 HTTP 500 触发错误 Toast（`error`） | **PASS** | 错误 Toast 弹出且发出 `error` 触觉 |
| 20 | Sheet | 长内容底部 Sheet 两档吸附（`375×1180`） | **PASS** | 默认 `peek (top=531, visH=649)` → 切 `full (top=118, visH=1062)` → 回 `peek (top=531)` → 下滑关闭 `remaining=0`（`31/32`） |
| 21 | Sheet | 短小底部 Sheet 不强拉成空盒子（`375×1180`） | **FAIL (P1-3)** | `···` 菜单 `natH=450px` 被拉成 `760px`（空出 310px，`confirm-sheet-short-menu-375.png`）；2 卷系列卡 `natH=624px` 被拉成 `760px`（`30-sheet-short-375.png`） |
| 22 | HeroCollapse | 问候头滚动收起吸顶视觉（`375×1180` 窄屏） | **FAIL (P1-1)** | `375` 收起态按钮折行掉到第二行，胶囊条撑爆至 `103px`（`09/11`） |
| 23 | HeroCollapse | 问候头滚动收起临界区滞回稳定（`820/1180`） | **FAIL (P1-4)** | `y=140 > 72` 处因 Hero 坍塌 `158px` 触发 Scroll Anchoring 回弹，导致 `is-collapsed` 回到 `false` |
| 24 | Updates | 追更页手绘花环空态 SVG（暖纸 & OLED） | **PASS** | `200×160`、`20` 矢量元素、零裁剪居中；`28/29` 双主题肉眼清雅精致 |
| 25 | DownloadRing | 下载进度环冷启动首帧检查 | **PASS** | `MutationObserver` 首帧同步捕获 `v=65 (off=17.59)` 与 `v=42 (off=29.16)`，零 `0%` 闪烁；`33-downloads-ring-warm.png` 肉眼准确 |
| 26 | v7.5 回归 | 满书架 3 视口 × 双主题零横向溢出 | **PASS** | 6/6 组合 `scrollWidth <= clientWidth` |
| 27 | v7.5 回归 | 空书库 3 视口 × 双主题纯净留白 | **PASS** | `hero=0, cards=0, empty=true`、零溢出；`34/35/36` 肉眼洁净 |
| 28 | v7.5 回归 | 分段 pill 在 grid↔list 重渲染后存活并平滑滑动 | **PASS** | `pillSurvived=true, movedPx=46` |
| 29 | v7.5 回归 | 读完朱红圆章无叠卡 & 全站零未预期报错 | **PASS** | 庆祝层显示时 `#reader-next-chapter-slot` 为空（`confirm-celeb-oled.png`），全流程 `console.error = 0`、`pageerror = 0` |

---

## 四、实拍证据清单（独立存放在 `%TEMP%/yejian-v80-falsifier/shots/`）

所有关键场景均经本官亲自肉眼逐张审视：
- 满书架三视口双主题：`01-lib-820x1180-warm.png`、`03-lib-820x1180-oled.png`、`05-lib-1180x820-warm.png`、`07-lib-1180x820-oled.png`、`08-lib-375x1180-warm.png`、`10-lib-375x1180-oled.png`
- 问候头收起吸顶三视口：`02-collapsed-820x1180-warm.png`、`04-collapsed-820x1180-oled.png`、`06-collapsed-1180x820-warm.png`、`09-collapsed-375x1180-warm.png`（P1-1/P1-2 铁证）、`11-collapsed-375x1180-oled.png`（P1-1/P1-2 铁证）
- 异形双层裱框：`12/13-coverfit-grid-*.png`、`14/15-coverfit-list-*.png`、`16/20-detail-wide-*.png`、`17/21-detail-narrow-*.png`
- Ambient Glow 白封面 vs 彩色封面：`18-ambient-white-warm.png`、`22-ambient-white-oled.png`、`23-ambient-red-oled.png`、`24-ambient-neon-oled.png`、`25-hero-white-oled.png`（同时复证单本 P1-2）
- OLED 阅读器与庆祝圆章：`26-reader-white-oled.png`、`confirm-celeb-oled.png`
- 追更空态 SVG & 下载进度环：`28-updates-empty-warm.png`、`29-updates-empty-oled.png`、`33-downloads-ring-warm.png`
- 窄屏底部 Sheet：`30-sheet-short-375.png`（P1-3 铁证）、`confirm-sheet-short-menu-375.png`（P1-3 310px 空盒铁证）、`31-sheet-peek-375.png`、`32-sheet-full-375.png`
- 空书库：`34-empty-820x1180-warm.png`、`35-empty-820x1180-oled.png`、`36-empty-375x1180-oled.png`

---

## 五、修复优先级建议（供开发线程快速返工）

建议一次补丁同时修完 4 个 P1（均是局部 CSS/JS 精准小改，预计改动 < 40 行）再交回复验：
1. **`v8-polish.css`**：`.hero-resume.is-collapsed .hero-actions` 补 `grid-column: auto; justify-content: flex-end;`（解决 P1-1）。
2. **`library.css` / `v8-polish.css`**：`.book-cover-badge`、`.book-select-dot`、`.book-progress-bar` 显式设 `z-index: 3;`（解决 P1-2）。
3. **`base.css` + `motion.js`**：`@media (max-width: 600px) .modal-backdrop.is-sheet .modal-panel` 改为 `height: auto; max-height: min(90vh, 820px);`，`measureSnap()` 的 `natural` 分支显式置 `height = 'auto'`（解决 P1-3）。
4. **`library.js` + `v8-polish.css`**：解决 Hero 收起坍塌 `158px` 触发 Scroll Anchoring 回弹问题（关闭 `overflow-anchor: none` 并配独立吸顶胶囊或固定外层占位高度，解决 P1-4）。
5. 顺手可带走 3 项 P2（`library.js:1515` 取消收藏改 `haptic('light')`、页数 `white-space: nowrap`、短文案与 `springTo` 阈值微调）。

---

## 六、Round 2 独立复验结论（最终 PASS）

- **复验时间**：2026-12-12 17:21–17:30（UTC+8）
- **复验范围**：全量重跑独立 CDP 证伪套件（真 `yejian-desktop.exe` × 2 隔离实例 `18871`/`18872` + Headless Chrome CDP，满书架 18 本 + 空书库 × 3 视口 `820×1180` / `1180×820` / `375×1180` × 暖纸/OLED 双主题），共生成 38 张 Round 2 全新实拍截图（`%TEMP%/yejian-v80-falsifier/r2-shots/`）并逐张肉眼审图。
- **静态与编译复核**：
  - JS `node --check`：**32 / 32** 通过（0 失败）
  - CSS 括号平衡：**11 / 11** 通过（0 失败）
  - Swift `swiftc 6.4.3 -frontend -parse`：**2 / 2** 通过（`HapticBridge.swift`、`MainViewController.swift`）
  - 残留旧桥排查：全站 `web-ui/js` 业务视图 **0** 处残余 `bridge.haptic(` 调用（仅保留 `motion.js:90` 底层降级兜底）。

> ### **最终判决：PASS（通过 · 34 / 34 核心检查项全部通过 · 0 P0 / 0 P1 / 0 未闭环 P2）**

### 1. 四项 P1 闭环逐条证伪与肉眼真图评语

| 编号 | 验证项 | Round 2 实测数据与肉眼审图证据 | 结论 |
|---|---|---|---|
| **P1-1** | `375×1180` 暖纸 & OLED 收起态 `.hero-resume.is-collapsed` | 双主题实测收起高度严格降至 **`59px`**（`≤ 64px`）、`singleRow = true`、`top = 8px`、`right = 361 ≤ 375`；肉眼审视 `10-collapsed-375x1180-warm.png` 与 `12-collapsed-375x1180-oled.png`：小封面 +「橘子海」+ 黑色「继续阅读」药丸严丝合缝共处单行毛玻璃胶囊内，精致紧凑、完全不折行、不压爆下方书单胶囊。 | **PASS** |
| **P1-2** | 异形双层裱框封面角标/进度条置顶 | 实测《终末食堂》窄竖排封面 `badge z-index = 4 > cover-fit-frame z-index = 1`，`elementFromPoint` 命中置顶 `onTop = true`；肉眼审视 `01/03/06/10/12/14/26` 系列态与单本态真图：系列卡右上角黑色「**共 3 卷**」、单本卡右上角绿色「**已读完**」与黑色「**20%**」、底部暖金进度条均 100% 清晰完整浮于最上层，零遮挡零截断。 | **PASS** |
| **P1-3** | `375×1180` 窄屏短小底部 Sheet 自然贴合 + 长 Sheet 两档不退化 | 书库 `···` 溢出菜单实测 `h = 450px, natH = 450px, waste = 0px`（`data-sheet-snap="natural"`），2 卷《星尘修理店》系列弹窗实测 `h = 624px, natH = 624px, waste = 0px`；肉眼审视 `31-sheet-short-menu-375.png` 与 `32-sheet-short-series-375.png`：底部「取消」「关闭」按钮紧贴列表末项，Round 1 的 310px/136px 巨型白板彻底消失。同时长内容书签 Sheet（`33/34`）保持默认 `peek (top=531, visH=649)` → `full (top=118)` → `peek (top=531)` → 下滑关闭无残留，两档吸附零退化。 | **PASS** |
| **P1-4** | 三视口 `y = 140 / 240 / 360` 滚动收起稳定 + 滞回不抖动 | **6 / 6 组合**（`820×1180` / `1180×820` / `375×1180` × 暖纸/OLED）全绿：`a0=false, a50=false` → `y=140 (a140=true, scrollY=140)` → `y=240 (a240=true, scrollY=240)` → `y=360 (a360=true, sticky top=8)` → 滞回 `y=45 (hyst=true)` → 回顶 `y=10 (exp=false)`，Scroll Anchoring 回弹彻底消除。 | **PASS** |

### 2. 三项 P2 闭环复核

| 编号 | 验证项 | Round 2 实测与肉眼证据 | 结论 |
|---|---|---|---|
| **P2-1** | 书架更多菜单取消收藏触觉走 `yejianHaptic` | 纯 `yejianHaptic` 通道实测收到 `styles = ["light"]`；全站业务视图已无残留 `bridge.haptic`。 | **PASS** |
| **P2-2** | 长作者名卡片《放課後…》「5 页」单行不折行 | 肉眼审视 `01/03/06/10/12/14/26` 全视口真图：作者名 `長谷川時雨 / Hasegawa ...` 优雅省略，右侧「**5 页**」在 820/1180/375 下全部稳稳单行齐平，不再折成两行。 | **PASS** |
| **P2-3** | 设置页去 `127.0.0.1` 文案（搜索仍命中）+ 庆祝副标题锐利度 + Sheet 落档耗时 | ① 设置页「仅本机回环 (127.0.0.1)」已清零（仅保留真实可复制的本机服务访问 URL `http://127.0.0.1:18871`），且搜索框输入 `127.0.0.1` 精准命中「系统健康与局域网连接」卡片（`data-search-keywords` 保留）；② 肉眼审视 `28-reader-celebration-oled.png`：「**白 · 读完啦**」已升级为深炭黑半透毛玻璃胶囊（`rgba(16,16,20,0.74)` + 纯白字），在纯白漫画页上与下方两个胶囊按钮视觉统一且极其锐利清晰；③ 长 Sheet 弹簧落档与 `light` 触觉收口至 **`316–318ms`**（Round 1 为 664ms，提速超 50%，稳落 300–450ms 理想区间）。 | **PASS** |

### 3. 既有 25 项零回归汇总
- P0-1 OLED 阅读器白页衬底（`rgb(34,34,33)` / 15,050 像素 `maxLum=33.9`）、P0-2 日/中/英 3 系列归并 + 9 单本零误合并、P0-3 白封面 vs 彩色封面 Ambient Glow（`alphaDark=0.113`，对比度 12.92–13.41:1）、P0-4 列表/详情异形双层裱框、P0-5 标签去重：**全部 PASS**。
- Hero 双向 FLIP（前向 22 帧 / 反向 21 帧真实位移缩放、`reduced-motion` 干净跳过）、全节点 Haptics（导航/分段/详情收藏与取消/书架菜单取消/书签/庆祝/Sheet 落档与关闭/CDP 500 错误 Toast **9/9 全通**）、追更手绘桂冠花环（`29/30` 暖纸 & OLED 清雅居中）、下载进度环冷启动首帧防 0% 闪烁（`65%/42%` 首帧同步落位）、分段 pill 重渲染存活（`movedPx=46`）、庆祝圆章无叠卡且 `pointerdown` dismiss 后结束卡干净回归、空书库 3 视口 × 双主题纯净留白、全流程 **0 `console.error` / 0 `pageerror`**：**全部 PASS**。

### 4. Round 2 实拍截图索引（`%TEMP%/yejian-v80-falsifier/r2-shots/`）
- `01/03/05/07/09/11-lib-*.png`（满书架三视口双主题，复核 P1-2 & P2-2）
- `02/04/06/08/10/12-collapsed-*.png`（三视口双主题收起吸顶，复核 P1-1 & P1-4）
- `13/14-coverfit-grid-*.png`、`15/16-coverfit-list-*.png`、`17/18/21/22-detail-*.png`（异形双层裱框全场景）
- `19/20/23/24/25-ambient-*.png`、`26-hero-white-oled.png`（白封面 vs 彩色封面氛围漫射 + 单本角标）
- `27-reader-white-oled.png`、`28-reader-celebration-oled.png`（OLED 阅读器衬底 + 庆祝圆章深色胶囊副标题）
- `29/30-updates-empty-*.png`、`35-downloads-ring-warm.png`（追更花环 + 下载进度环）
- `31-sheet-short-menu-375.png`、`32-sheet-short-series-375.png`、`33-sheet-peek-375.png`、`34-sheet-full-375.png`（短/长 Sheet 完整对照）
- `36/37/38-empty-*.png`（空书库三视口双主题）

