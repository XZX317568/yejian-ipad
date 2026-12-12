# v8.0 满书架真图基线体检报告（18 本多风格漫画 × 3 视口 × 双主题压测）

- 日期：2026-12-12
- 体检方式：真实 `yejian-desktop.exe`（debug 构建，分支 `work/v6-books-reader`）+ headless Chrome CDP 实拍 30 张截图（2x DPR），逐张人工肉眼审阅 + DOM 几何指标实测（`metrics.json`），**非静态推断**。
- 数据样本：18 本真实漫画（4×《ルナの海》第1–4巻、2×《星尘修理店》Vol.1/2、3×《终末食堂》第一–三卷、9 本单册含 30+ 字日中超长书名、宽/窄/标准三种原生宽高比、阅读进度 0–100% 全谱系、2 本已读完、5 本收藏）。样本与截图存档：`%TEMP%/yejian-v80-audit/`（fixtures/、shots/、run/metrics.json）。
- 说明：本线程只读体检，未修改任何产品源码。测试数据目录经 junction 重定向至 `D:/Documents/aidoku/.scratch/v80-cdp-data-real`（exe 无法写入 `C:\Users` 下目录，os error 5 环境约束，详见 §1）。

---

## 1. 环境与样本说明

| 项 | 值 |
|---|---|
| 后端 | `rust-reader/target/debug/yejian-desktop.exe` `--data-dir/--ui-dir/--port 0/--token/--no-open` |
| 数据目录 | `%TEMP%/yejian-v80-audit/data` → junction → `D:/Documents/aidoku/.scratch/v80-cdp-data-real`（**exe 的 tokio 运行时对 `C:\Users\...\Temp` 下路径写 SQLite 直接 os error 5 / sqlite error 14，必须重定向到 D 盘物理路径**——这个环境怪癖值得记住，排查"本地起不来"先查这里） |
| Chrome | `C:/Program Files/Google/Chrome/Application/chrome.exe` headless=new，CDP 端口经 `user-data-dir/DevToolsActivePort` 读取（**勿从 stdout 正则——后端进程的 stdout 会因 Windows 管道继承混入 chrome 日志流，误配端口，本次实测踩中**） |
| 视口 | 820×1180（竖屏）/ 1180×820（横屏）/ 375×1180（窄屏），DPR 2 |
| 主题 | warm_paper / oled_black（`PUT /api/settings/app {theme}`） |
| 数据播种细节 | `completed` 只能通过 `PUT /api/library/{id}/progress` 的 `completed` 字段设置；`PATCH /api/library/{id}` 会静默忽略该字段 |

### 样本构成（与体检覆盖点的对应关系）

- **系列组**：ルナの海第1–4巻（日文卷号）、终末食堂第一–三卷（中文数字卷号）、星尘修理店 Vol.1/2（西文卷号）——三种卷号格式分别命中/绕开系列归并正则，是本体检的核心对照组。
- **长书名**：`放課後、時空の裂け目で出会った少女は銀河系最後の図書館管理员だった件`（30+ 字符日中混排）——网格/详情/列表三处换行压测。
- **宽高比**：标准 2:3（多数）、宽 880×1100（比例 0.80）、窄 660×1150（比例 0.57）——封面容器裁切策略压测。
- **色调**：深夜蓝（ルナの海/星尘）、墨黑（终末食堂）、纯白（《白》）、米白（复古咖啡）、樱粉（さくら便り）、紫红霓虹（霓虹脉冲）——OLED 黑底融化与白底淹没两个极端都有真样本。

---

## 2. 逐屏视觉体检结论（附实测指标）

### 2.1 书库网格 · 竖屏 820 暖纸（grid-portrait-warm-top/scrolled）

实测：`.book-grid` 4 列 ×180px、gap 24/20、卡片宽 180 高 270（**17/17 全部锁死 1.5 宽高比**）、行标题高 18.5px（长书名两行 36.9px）。页面 scrollH 2444 出现真实滚动，hero 高度 210px。

- ✅ 暖纸下明暗封面层次可读性整体良好：深色系（ルナの海 4 本并排）借 cover-rim 内描边从米纸底上浮起，纯白《白》与樱粉《さくら便り》也有清晰剪影。
- ❌ **封面裁切吞噬内容**：所有封面被强制裁成 1.5（660×1150 的窄封面左右各被切掉约 13%，终末食堂的竖排"终末食堂 第X"书脊文字被裁掉半边字，肉眼可见"终"字出头出血）。880×1100 的宽封面上下被切约 12%。 manga 封面排版通常把标题和卷号压在四角，center-crop 到 1.5 对真实出版物是系统性毁容。
- ❌ **系列组散乱**：ルナの海第1–4巻与终末食堂第一–三卷共 7 本在网格里平铺散落（占了近一半首屏），只有星尘修理店 Vol.1/2 被归并（显示"共 2 卷"角标）。根因见 §3-P0-1。
- ⚠️ 长书名卡片标题两行 36.9px vs 单行的 18.5px，行底"作者/页数"行不齐，整体网格节奏被少量长标题书打破（可接受但可优化，见 P2）。

### 2.2 书库网格 · 横屏 1180 暖纸/OLED（grid-landscape-*）

实测：5 列 ×163px，cover 163×245，scrollH 1915。hero 宽 896。

- ✅ 5 列密度舒服，卡片间呼吸感好于竖屏。
- ❌ **OLED 下深色封面融化**（grid-landscape-oled）：ルナの海深夜蓝封面（边缘 RGB ≈ (4,12,30)）在纯黑底上几乎无剪影，`--cover-rim` 的 `rgba(255,255,255,0.16)` 内描边在 163px 宽度下只有 1px 物理宽度且被 `border-radius:10px` 吃掉大部分，深色书"消失"在黑里。同时 **OLED 阴影缺失**（shadow-card 用 rgba(0,0,0,0.4) 投在纯黑上等于没有）——亮封面（白/樱粉/咖啡）靠自身亮度浮起，暗封面两头落空。
- ⚠️ hero 卡封面在横屏下高度 210px 容器里挤不下 112px 宽×168px 高的封面+上下 padding，封面顶/底各溢出容器边界外（肉眼观察 hero 封面上下贴边），原因是 `.hero-cover{width:112px}` 只约束宽度，高瘦封面（窄比例原图）会让 img 高度超过卡内空间。

### 2.3 书库网格 · 窄屏 375 暖纸/OLED（grid-narrow-*）

实测：2 列 ×167.5px，cover 168×251，scrollH 3788。hero 高 217px、宽 347。

- ✅ hero 卡响应式正确：`@media (max-width:680px)` 触发 82px 封面 + 按钮区 `grid-column:1/-1` 换行横排，排版不挤压。
- ❌ **页头主标题被副标题挤爆**：`《放課後、時空の裂け目で出会った少女は銀河系最後の図書館管理员だった件》还差 4 页读完·共 18 本` 副标题在 375px 下折成三行（第一屏纵向空间被吃掉约 90px），而 header 没有 line-clamp 保护。
- ⚠️ 分类胶囊（全部/在读中/未开始/已完结/本地归档）横向溢出被 mask 渐隐处理（library.css:174-180），属既有设计，但"已完结"chip 在首屏位置被裁半个字，视觉像 bug（P2 建议首 chip 起加 scroll-padding）。

### 2.4 hero 卡（全视口 × 双主题）

- ❌ **`hero-collapsed` 滚动折叠确认未实现**（v7.5 P2-7 遗留）：全部 6 个 scrolled 场景 `heroVisible:true / heroCls:"hero-resume has-ambient"`、`heroCollapsedAnywhere:false`，scrollY 1062px 后 hero 依然完整占位。grep 全代码库零匹配——**该功能从未写进代码，是纯设计稿残留**。建议：要么实现（滚动 >hero 高度后折叠为 56px 单行"继续阅读《X》"浮条），要么从设计中正式移除。
- ⚠️ OLED 下 hero 的紫色漫射（霓虹脉冲封面）效果不错，但**进度文字 `第 2/5 页 · 40%` 用了 `--ink-3`，在漫射底色上对比度约 2.8:1**（低于 WCAG AA 4.5:1），且 hero 内"作品详情"是次级灰胶囊而"继续阅读"是白色实底——OLED 下白底黑字按钮的视觉重量过重，喧宾夺主压过封面和标题（见 P1）。
- ⚠️ hero 封面无 `aspect-ratio` 无 `max-height`（`.hero-cover` 仅 `width:112px`，library.css:49），窄比例封面会拉高整张卡。

### 2.5 详情页 · 亮封面暖纸（detail-light-cover-portrait-warm）

实测：hero 卡 780×411、封面 200×300 锁 1.5、标题 26px/32px 高、ambient `blur(46px) saturate(1.5) opacity 0.17`、mask `42% → 96%` 渐隐。

- ✅ 樱粉《さくら便り》在暖纸下氛围漫射克制、干净，视觉完成度最高的一屏。
- ❌ **详情页标签重复**：`科幻 校园 科幻 校园 长篇连载中`——源码级 bug 实锤（detail.js:740 `[...(info.genre||[]), ...(info.tags||[])]` 直接把 genre 与 tags 两个数组拼接渲染，而本地归档书的 genre/tags 落库时本来就是同一份数据，于是每个标签出现两次）。ルナの海页是 `科幻 冒险 科幻 海洋`（混有差异），终末类书会整排翻倍。**P0**，因为这是数据管线缺陷不是 UI 瑕疵：去重解决不了根因，落库时不应把同一份 tag 同时写进两列。
- ⚠️ 长书名 26px 标题在宽屏两行 63px、窄屏四行 80px，视觉重量过大（窄屏尤其：标题区吃掉 hero 近一半高度）。建议详情标题 `clamp(20px, 2.4vw, 26px)`。
- ⚠️ 右上"编辑"铅笔图标（detail.js:325 `data-action="edit-meta"`）悬空的轮廓笔画过细（1.5px stroke @24px），在暖纸上几乎不可见。

### 2.6 详情页 · 暗封面暖纸 / OLED（detail-dark-cover / detail-mono-cover-oled / detail-white-cover-oled）

实测：OLED hero 底 `rgb(19,19,22)`、ambient opacity **0.30**。

- ❌ **OLED 详情页白封面致盲泛光（本体检最严重单点视觉问题）**：纯白封面《白》的详情页，ambient 漫射把整张 hero 卡的上 2/3 洗成大片亮灰雾（像素采样 hero 中段 ≈ rgb(60,60,64) vs 卡片底 rgb(19,19,22)），标题与按钮浮在灰雾上、卡片边界完全消失，看起来像"渲染 bug"而非"氛围光"。根因：`opacity:0.30`（library.css 的 OLED 覆写）对高亮度封面没有亮度感知衰减——漫射强度应当随封面平均亮度反向缩放（亮封面 <0.12，暗封面可到 0.35）。墨与白之间（半白封面）同样中枪但稍轻。
- ⚠️ 暖纸下暗封面（ルナの海第2卷）漫射偏淡紫灰，反而把暖纸的"暖"洗掉了，色偏与封面蓝不统一（saturate(1.5) 在暗蓝上提升有限）。

### 2.7 系列扇形展开（series-portrait-warm/oled）

实测：modal 398×306，`coverCount:4`、volumeRow 3 行。

- ❌ **系列归并正则缺陷（核心结构性发现）**：`VOLUME_PATTERNS`（library-flow.js:48-90）的单位字符表是 `卷话話集册冊回部篇期`——**漏了日文「巻」**（U+5DFB，与中文「卷」U+5377 不同字），也**不支持中文数字**（第一卷/第二卷）。结果：`ルナの海 第1巻`×4 与 `终末食堂 第一卷`×3 全部归并失败平铺散落，只有 `Vol.1/2` 命中。对一个面向日漫的漫画阅读器，「第N巻」是最常见的日版卷号格式——这不是边角 case，是主路径失效。扇形展开本身（星尘修理店 2 卷）工作正常。
- ⚠️ modal 内容偏空：306px 高的底部抽屉里 2 行卷册列表+大按钮，留白多；卷行左侧 32px 封面缩略图小到看不清（P2）。
- ⚠️ 文案 `已读完 0 / 2 卷` 中 0 用强调色是反直觉的（0 不值得强调），建议只在 ≥1 时高亮。

### 2.8 列表视图（list-portrait-warm/oled）

实测：17 行、行高 91/91/90 一致、缩略图 44×66 锁 1.5。

- ✅ 行节奏整齐、信息密度合理，系列行（星尘修理店）正确显示"共 2 卷"+ chevron。
- ❌ **列表缩略图同样 1.5 裁切毁容**（与网格同根因），44px 宽下切掉的标题文字比例更大，缩略图基本沦为色块。建议列表缩略图改用 `object-fit:cover + aspect-ratio 跟随原图` 或放宽到 0.72 容器比例并 `object-fit:contain`（灰边可接受，毁容不可接受）。
- ⚠️ "收藏"胶囊与"阅读"按钮并排时，收藏是描边小胶囊、阅读是填充大胶囊，两个 pill 视觉权重倒置（收藏是状态、阅读是动作，动作已经够显眼了）。

### 2.9 追更页（updates-portrait-warm/oled + updates-history）

- ❌ **空态仍是茶杯 SVG**（`.updates-empty-art`，10 个 stroke path）——v7.5 报告 P2-8 的"桂冠 wreath 资产缺失"结论本轮复核仍然成立：assets 目录无 wreath 文件、代码零引用。空态版面本身成立（大留白 + 文案 + 双按钮），但插画与"追更"语义无关。
- ✅ 阅读历史 tab（12 行真实数据）完成度高：分组"今天 12 部"、行内进度条+继续阅读按钮清晰。
- ❌ **dl-ring 下载环本轮无样本可测**（本地归档库无网络源，触发不了下载）——v7.5 P2-8 的 `aria-valuenow="0"` 首帧闪烁问题维持"疑似存在，无法闭环"，报告中降级为 P2 并注明验证方法。
- ⚠️ 阅读历史长书名行内截断正常（单行 ellipsis），但 tab 胶囊"追更动态/阅读历史"的选中态在 OLED 下只是更深一点的灰，弱到要凑近看（对比度不足）。

### 2.10 阅读器（reader-portrait-warm/oled + HUD）

实测像素采样：暖纸与 OLED 两图的四角与页边距颜色**完全相同** rgb(246,243,236)。

- ❌ **OLED 阅读器环境色钳制失效（真 bug，已定位到行）**：reader.js:646 `theme === 'oled'` 与实际存储值 `'oled_black'`（state.js:10 `VALID_THEMES`）不匹配，`oledClamp` 永远为 false → `sampleAmbientBackground`（reader-ambient.js:108）对漫画页白边采样后不执行 0.14 亮度衰减（reader-ambient.js:95-100），**OLED 深夜里整页被 rgb(246,243,236) 米白衬底包围**，等于开着手电筒看漫画。截图实锤：reader-portrait-oled 与 reader-portrait-warm 的衬底色值逐像素一致。修复是一行：`theme.startsWith('oled')`（或改用 `state.js` 里已有的 isDark 判定）。
- ⚠️ HUD 中央点击展开逻辑在合成 PointerEvent 下不触发（`hudVisible:false`），可能是真机 touch 路径与合成事件差异——本条标注为"未能闭环验证"，建议真机复测；但从 v7.5 报告看 HUD 在真实交互下工作过，暂不计缺陷。
- ✅ 页面本体渲染、RTL 页码胶囊（`RTL · 2/5`）、edge bump 等视觉稳定。

### 2.11 尺寸汇总（可直接用于验收）

| 项 | 竖屏 820 | 横屏 1180 | 窄屏 375 |
|---|---|---|---|
| 网格列数 | 4 ×180px | 5 ×163px | 2 ×167.5px |
| 封面容器 | 180×270 (1.5) | 163×245 (1.5) | 168×251 (1.5) |
| hero 卡高 | 210 | 210 | 217 |
| scrollH | 2444 | 1915 | 3788 |
| 详情封面 | 200×300 (1.5) | — | 128×192 (1.5) |
| 详情标题 | 26px / 2行63px(长书名) | — | 22px / 4行80px |

---

## 3. 可执行精修清单（P0/P1/P2）

### P0 —— 影响核心体验/明确 bug，建议本迭代修

**P0-1 系列归并漏日文「巻」与中文数字卷号（主路径失效）**
- 文件：`rust-reader/web-ui/js/views/library-flow.js:48-90`（`VOLUME_PATTERNS` / `parseSeriesTitle`）
- 修法：`第\s*([0-9０-９]+|[一二三四五六七八九十百]+)\s*[巻卷]`——单位字符表加入 `巻`（U+5DFB），数字组加入中文数字一二三四五六七八九十（与卷内已有的阿拉伯+全角数字并列）；同步检查 `卷N` 反向格式与 `#N`。
- 验收：《ルナの海 第1–4巻》归并为 1 张系列卡（角标"共 4 卷"）、《终末食堂 第一–三卷》归并 1 张、网格首屏卡片数从 17 降到 13。

**P0-2 OLED 阅读器白边衬底不压暗（一行 bug，深夜阅读致命）**
- 文件：`rust-reader/web-ui/js/views/reader.js:646`
- 现状：`theme === 'oled'` 但 `VALID_THEMES` 里只有 `'oled_black'`（state.js:10），`oledClamp` 永远 false。
- 修法：`const oledClamp = Boolean(store.appSettings?.night_override) || String(theme).startsWith('oled') || ...`；顺手全局 grep `'oled'` 精确等值比较（可能还有同型 bug 潜伏）。
- 验收：OLED 主题打开任意白边漫画页，`.reader-stage` 背景从 rgb(246,243,236) 变为 ≤ rgb(40,40,42)。

**P0-3 详情页标签翻倍（数据管线缺陷）**
- 文件：`rust-reader/web-ui/js/views/detail.js:740`（渲染拼接处）+ 落库侧 genre/tags 写入逻辑（后端 import 管线）
- 修法：短期前端 `[...new Set([...(info.genre||[]), ...(info.tags||[])])]` 去重止血；根治查后端为什么把同一组 tag 同时写入 genre 与 tags 两列，修正落库映射。
- 验收：《放課後…》详情页标签区从 `科幻 校园 科幻 校园 长篇连载中` 变为 `科幻 校园 长篇连载中`。

**P0-4 OLED 详情页白封面泛光失控**
- 文件：`rust-reader/web-ui/css/library.css` `.detail-hero-ambient`（OLED 覆写 `opacity:0.30`）
- 修法：漫射强度按封面亮度感知缩放。两个可选实现——(a) CSS-only 不可行，需 JS：ambient.js 取色时已算 palette，把封面平均亮度写入 `--ambient-lum`，CSS 用 `opacity: calc(0.30 - var(--ambient-lum) * 0.22)` 类公式（亮度 1.0 → 0.08，亮度 0.2 → 0.26）；(b) 简单版：OLED 下直接降到 0.18 并加 `mix-blend-mode: screen` 上限保护。
- 验收：《白》详情页 hero 卡边界重新可辨（漫射区与卡底 ΔRGB ≤ 25），标题文字对比度 ≥ 4.5:1。

**P0-5 封面强制 1.5 裁切毁容真实出版物排版**
- 文件：`rust-reader/web-ui/css/library.css` `.book-cover`（aspect-ratio 1.5 容器 + object-fit:cover）
- 修法：容器保持 1.5 网格节奏（正确的设计目标），但 `object-fit` 改 `contain` 会出灰边——推荐折中：**双通道渲染**，底层用同一封面 blur(20px) 填满容器（Ambient 式 letterbox）、上层 contain 完整封面。这是 Apple Books / Panels 对非标准比例封面的标准解法。若嫌改动大，至少把 object-position 从 center 改为 `center 20%`（漫画标题多在上半部，少切标题）。
- 验收：终末食堂竖排书脊文字完整可读、宽封面上下不再切掉作者名。

### P1 —— 明显拉低质感，建议下个迭代

**P1-1 `hero-collapsed` 滚动折叠未实现（设计承诺未兑现）**
- 证据：grep 全库零匹配；6 场景实测 scrollY 1062 后 hero 完整占位 210px。
- 建议实现规格：scrollY > hero高度+40 后 hero 折叠为 `height:56px` 单行浮条（封面 32px + "继续阅读《书名》 第X/Y页" + 播放键图标），`position:sticky top:8px`、`transition: height 260ms + opacity 200ms`；回滚到 <40px 展开还原。若产品决定不做，把设计稿里的描述删掉，别让体检反复挖坟。

**P1-2 OLED 网格深色封面融化（rim/shadow 双重失效）**
- 文件：`css/tokens.css` OLED 段 `--cover-rim: rgba(255,255,255,0.16)` 与 `--shadow-card`（rgba(0,0,0,0.4) 投黑底无效）
- 修法：OLED 下 rim 提到 `rgba(255,255,255,0.28)` 且宽度从 1px inset 改 `0 0 0 1.5px inset`；shadow 改为"光晕式" `0 0 0 1px rgba(255,255,255,0.06), 0 2px 12px rgba(0,0,0,0.8)`（深色主题阴影的意义是加深层叠而不是提亮）。
- 验收：ルナの海四本在 OLED 网格里有清晰可数的剪影边界。

**P1-3 列表视图缩略图同源裁切 + 44px 下信息归零**
- 修法：列表缩略图容器放宽为 `aspect-ratio: 0.72; width:48px` 配 `object-fit:contain` + 底色 `--fill-2` letterbox；或跟随 P0-5 的双通道方案组件复用。

**P1-4 OLED 阅读器 HUD/胶囊对比度与页边顶光**
- 页码胶囊 `RTL · 2/5` 在白边衬底上是浅灰半透（rgba(128,128,136,0.28) 底），P0-2 修复后衬底变深会自动改善；若修后仍淡，提到 0.42 alpha。

**P1-5 hero 进度文字与按钮权重（双主题）**
- `--ink-3` 进度文字在漫射底上 2.8:1 → 换 `--ink-2` 或加 `text-shadow: 0 1px 2px var(--bg-elevated)`；"作品详情"次级按钮在 OLED 下用 `--fill-2` 而非白底降权。

### P2 —— 抛光项

- **P2-1** 窄屏页头副标题无 line-clamp：`.page-header .header-subtitle` 加 `-webkit-line-clamp:1`（宽屏 2），长书名不再吃掉 90px 首屏。
- **P2-2** 详情页标题随宽度缩放：`clamp(20px, 2.4vw, 26px)`，窄屏四行 80px → 三行 66px。
- **P2-3** 网格标题两行/单行高度不齐：`min-height` 统一两行占位（37px）或 `-webkit-line-clamp:1` 单行截断（推荐后者，网格节奏更整齐）。
- **P2-4** 系列 modal 卷行缩略图 32→44px、行高 56→64px，容积利用更饱满；"已读完 0/2 卷"的 0 去掉强调色。
- **P2-5** 追更空态 wreath 桂冠插画资产仍缺失，茶杯 SVG 与"追更"语义无关——按 v7.5 P2-8 原方案补资产（本次复核：assets 目录无 wreath、代码零引用，状态未变）。
- **P2-6** dl-ring `aria-valuenow="0"` 首帧闪烁本轮无法闭环（本地库无下载场景）——验证方法：挂一个网络源触发真实下载，首帧读 `aria-valuenow`；疑似修复方向是渲染前从 progress store 同步初始化而非默认 0。
- **P2-7** HUD 合成事件不触发中央展开——真机复测项，若真机正常则关闭此项。
- **P2-8** 分类胶囊横向滚动在 375px 下首个被裁 chip（"已完结"）视觉像 bug：`scroll-padding-inline-start: 12px` 或 mask 起止各加 12px 缓冲。
- **P2-9** 详情页右上编辑铅笔图标 stroke 过细：换 2px stroke 或填充版图标。
- **P2-10** 网格 `.book-card::before` 呼吸微光（OLED 9s 循环）在 4 列网格下同相位闪烁——建议按卡片索引加 `animation-delay: calc(var(--i) * -1.3s)` 去同步化。

---

## 4. 复核清单（哪些 v7.5 结论本轮闭环/维持）

| v7.5 编号 | 结论 | 本轮复核 |
|---|---|---|
| P2-7 hero-collapsed 疑似未实现 | 升级 P1-1 | **实锤：grep 零匹配 + 6 场景实测不折叠** |
| P2-8 wreath 资产缺失 + dl-ring 0 闪帧 | 维持 P2-5/P2-6 | wreath 实锤仍缺失；dl-ring 无网络源无法闭环，降级观察 |
| P1-1 liquid pill 重渲染丢失 | 本轮未覆盖 | 满书架压测未走筛选交互路径，不在本次范围 |
| P1-2 完结庆祝与章末卡重叠 | 本轮未覆盖 | 需读完触发，不在本次范围 |

## 5. 附：测试环境陷阱（给后续测试线程）

1. `yejian-desktop.exe` 写 `%TEMP%`（C:\Users 下）必现 os error 5 / sqlite error 14 —— junction 重定向到 D 盘物理路径是唯一解法。
2. Chrome CDP 端口**必须**读 `user-data-dir/DevToolsActivePort`，从 stdout 正则匹配会被后端进程混入的输出污染（Windows 管道继承）。
3. `completed` 标志只能走 `PUT /api/library/{id}/progress`，PATCH 静默忽略。
4. 杀进程用 `kill-zombies.ps1`（工作区已留），bash 单行 powershell 的 `$_` 会被吞。
