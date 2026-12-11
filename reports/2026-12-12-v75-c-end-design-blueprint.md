# 页间 v7.5 · C 端美学、小巧思与微动效蓝图

> 撰写：Senior Consumer Product Designer & Motion Director 视角（2026-12-12）
> 用户目标原话：**「做出审美最好的 ui，加入各种小巧思和微动效，不要做成 b 端产品，我需要你做出 c 端产品的那种让人惊艳的感觉」**
> 性质：设计规格（Spec），可直接分包开发。**不改任何 `rust-reader/**` 代码**；所有 DOM 契约 ID / `data-*` 选择器保持原样，只增不删。

---

## 第一部分 · 实查设计参考笔记（2026-12-12 凌晨实测）

按用户保存的设计参考工作流（`design-resources.md`），本轮实际访问了 4 个来源。**以下严格区分「实际看到」与「访问受阻」，无一编造。**

### 1. 60fps.design —— 实查成功，收获最大 ✅

实际用浏览器打开首页、`/shots/filter/segmented-control`、5 个具体 shot 详情页。该站是移动端微交互的活体字典：2193 个 Shots、505 个 App，分类体系本身就揭示了 C 端动效的完整语义场——**Gesture 层**（Tap/Drag/Flick/Pull/Long Press/Pinch）× **Object 层**（Tabs/Bottom Sheet/Toast/Checkmark/Counter/Segmented Control/Empty State/Success State）× **Technique 层**（Spring Physics/Stagger/Morph/Parallax/Shimmer/Particles/Reveal）。这对我们最大的启示是：**微动效不是装饰，而是有明确归属对象的「交互语义」**——每个效果都要回答「这是哪个手势、作用于哪个对象、用什么物理」。

逐个 shot 详情页有逐帧拆解的文字描述，实摘四条直接可用的：

- **Threads Custom Reactions**（实读）：「heart like button featuring a **floral particle burst and dynamic counter spring**」——点赞心形不是简单放大，而是花瓣粒子迸发 + 数字计数器弹簧跳动。→ 直接翻译为页间的「收藏心形迸发 + 未读计数弹簧」。
- **Airbnb Tactile Tab Button**（实读）：「Upon tapping a tab, the button **scales down slightly** to provide tactile feedback. The active state…**shifts** to the selected item. The content area below **cuts instantly to skeleton loaders**…followed by the actual content cards **sliding and fading upward with a staggered timing**」——三个层次：按压即时反馈（scale down）、激活态位移（不是瞬切）、内容区「骨架 → 错峰上滑淡入」。→ 这是我们分段控件与 tab 切换的标准答案。
- **Revolut Select Plan**（实读）：「…synchronized crossfade of pricing text and features, horizontal translation of floating cards, and an **ambient background gradient color morph** (purple to dark green to warm bronze)」——切换分段时，**环境背景色随之渐变**，内容交叉淡化。→ 直接对应我们的主题切换「柔纱渐变」与详情页封面氛围色。
- **Google Photos Feature Intro**（实读）：「Full-bleed background images **auto-advance with smooth crossfades behind a dark gradient scrim** while text prompts update in sync. A prominent 'Try it out' pill button…features a **dynamic animated rainbow glow running along its perimeter**」——柔焦背景交叉淡化 + 主按钮边缘流光。→ 对应我们的 Hero 继续阅读卡与主 CTA 的「呼吸微光」。

另有 **Cash App Lock Card**（点按锁定 → 卡片 UI 整体变暗 + 灵动岛式认证反馈）——「按下即整个表面变暗响应」这一触觉语义可借用。

### 2. beui.dev —— 实查成功，拿到成体系的运动规范 ✅

这是一个 React 动效组件库，但其 **`/docs/motion-patterns` 文档是纯技术无关的设计哲学，可直接当我们的动效宪法**。实读全文，核心四条决策框架：

1. **Check frequency（查频率）**：「Repeated actions should feel nearly instant. Save expressive motion for moments users see occasionally. 100× a day: no choreography. Rare moments: more delight.」——每天做 100 次的操作不许有编排；罕见的时刻才配惊喜。→ 这决定了我们「翻页零动效、完成一章有仪式」的配比。
2. **Choose the physics（选对物理）**：「ease-out for entrances, ease-in-out for movement, linear for progress, springs for gestures」——进场用 ease-out，位移用 ease-in-out，进度用 linear，手势跟随用弹簧。
3. **Motion tokens（运动令牌）**：`EASE_OUT [0.16, 1, 0.3, 1]`（进场快出慢收）、`EASE_IN_OUT [0.77, 0, 0.175, 1]`、时长规范：**按压反馈 100–160ms / 弹层 125–200ms / 下拉 150–250ms / 模态抽屉 200–500ms / 界面动效默认 <300ms**。
4. **Reduced motion is a designed state（减弱动效是被设计的状态）**：「Keep meaning. Remove travel. Preserve opacity, color, and instant state changes. Drop parallax, large transforms, repeated scale, and spring overshoot.」——保留透明度/色彩/即时态变化，去掉位移/大幅变换/弹簧过冲。

另实读了 **bottom-sheet 组件**（Vaul 式拖拽吸附：`snapPoints` 多档高度 + 惯性 + 拖拽跟随）与 **animated-toast-stack**（toast 堆叠 + 滑走消除）。其组件清单里还有「Bloom Menu / Magnetic Button / Like Button / Dynamic Island / Download Button / Bookshelf」等活体范例——虽然我们不用 React，但这些都是可翻译为纯 CSS/JS 的成熟交互范式。

### 3. recent.design —— 实查成功，捕捉到两个绝佳微交互意象 ✅

视觉灵感库，首页 Interface 类作品实读两条：

- **Save Button Film Peel**（作者 ozkan，42K impressions）：「a protective film is peeled off before clicking, transitioning the label from **Save to Saved**」——保存按钮有一层「保护膜」，点击时被撕下，标签从 Save 变成 Saved。→ 这是「收藏/书签」动作最诗意的隐喻：**撕膜=启封**。我们借其神而非其形（不碰 3D），演化为书签缎带的「就位揭开」动效。
- **Folder Open Interaction**（作者 Elia，54.9K impressions）：「a folder component **fans its contents out like a physical folder** when opened, with image cards spreading in an arc above the frosted folder shell」——文件夹打开时内容像纸牌一样扇形展开。→ 直接对应我们「系列合集卡」的卷册展开：点开系列时，各卷封面以弧线扇出。这正是 C 端「玩具感」的精髓。

### 4. Mobbin —— 本轮访问受阻，如实标注 ⚠️

实际打开 `mobbin.com/browse/ios/apps`：首屏仅能读到营销页正文（"Where teams and agents find designs that work… Over 600,000 shipped screens… Join for free / Connect MCP"），**全部真实 App 界面/流程内容均在注册登录墙后，本轮未注册因此无法核看任何具体屏幕**。按用户工作流要求：不将访问失败写成网站无效，仅标注「内容受登录墙限制，本轮未取得界面级证据」。Apple Books / Panels / Kindle 的阅读器范式我们依据既有常识与 v7.3 已落地成果推断，不冒充来自 Mobbin 实查。

### 小结：四条可落地的翻译原则

| 来源 | 拿走的硬货 |
|---|---|
| 60fps | 微交互的「手势×对象×物理」语义三分法；心形粒子迸发+计数弹簧；tab 三连（按压缩→激活位移→骨架错峰入场）；分段切换时环境色渐变 morph |
| beUI | 动效宪法：频率决定编排权、物理匹配动作、时长规范表、reduced-motion 保留意义去除位移 |
| recent.design | 撕膜启封（收藏/书签隐喻）、文件夹扇形展开（系列合集） |
| Mobbin | 受阻标注，未取证 |

---

## 第二部分 · 现状「B 端工具感」逐项毒舌诊断

基于对 `web-ui` 实际源码（tokens.css / base.css / shell.css / library.css / reader.css / app.js / state.js / library.js / detail.js / discover.js / updates.js / settings.js）与 7 张真实渲染截图（detail/discover/updates/settings/netcenter/dedup-820-warm 等）的逐像素对照。**每一条都有据可查。**

### A. 全局层 —— 骨架就是 B 端的

**A1. 视图切换是「网页刷新」，不是「应用转场」。**
`app.js:renderActiveView()` 直接 `container.innerHTML = …` 整块替换，`state.js:navigate()` 里 `window.scrollTo({behavior:'instant'})`。证据：CSS 全文检索，**没有任何一条 view-enter / view-exit 过渡动画**。点底部导航 = 页面瞬间变成另一个页面，连 150ms 的淡入都没有。这是所有 B 端后台的共同特征；C 端应用（Apple Books/Arc/Things）切换 Tab 必有视线连续性的微转场。

**A2. 底部导航激活态是「死的高亮块」，不是「活的指示器」。**
`shell.css:.bottom-nav-item.active` 只是给当前按钮加 `background: var(--accent-soft)` —— 点哪个，哪个原地变亮，**没有指示器在按钮之间滑动的空间叙事**。C 端产品的灵魂细节恰恰是「那颗小胶囊/那颗液滴从旧位置流动到新位置」（磁性液态指示器），让用户感到界面是「一块连续的物理表面」而非「五个独立按钮」。

**A3. 模态只「进场」不「退场」，且没有 iOS Sheet 的深度感。**
`state.js:closeModal()` 是 `root.innerHTML = ''` —— **瞬间消失，零退场动画**。进场虽有 `popIn`/`slideUp`，但：(a) 没有背景内容 scale-back 的纵深（iOS Sheet 标志性的「后面的世界缩小变暗退后」）；(b) 没有拖拽关闭（drag-to-dismiss）的橡皮筋手感；(c) 没有 snap points。这是「网页弹窗」不是「原生 Sheet」。

**A4. Toast 是「公告栏通知」，不是「轻反馈」。**
`state.js:showToast` 用 setTimeout 改 opacity + translateY(-8px)，机械、线性、无弹簧。成功/失败/信息用同一套动效，没有语义区分；没有堆叠层叠关系；不能滑走。

### B. 文案层 —— 一开口就暴露工程师身份

这是 B 端感最致命、最便宜修复的一层。实录现网文案：

| 位置 | 现状文案（截图实证） | 为什么 B 端 |
|---|---|---|
| 探索页副标题 | 「四大漫画源生态统一中心 · Aidoku / Mihon (Suwayomi) / JS 扩展源 / OPDS (Komga·Kavita)」 | 用户看到「生态统一中心」「协议名」会以为打开了开发者文档 |
| 探索页按钮 | 「网络与选优」「生态接入指南」「源与仓库管理」「并发搜书」 | 「选优」「接入」「并发」全是工程词 |
| 搜索占位 | 「输入漫画名，跨四大生态并发搜索…」 | 「并发」是教科书词汇 |
| 去重结果 | 「智能选优 · Komiic 漫画 (92分)」「延迟最低 86ms · 近 30 天成功率 99%」「71分 154ms」「设为首选」「直达」 | 这是监控大盘，不是书架 |
| 网络中心 | 「网络分流・代理・自动过盾与选优中心」「一键全源测速体检」「CF 自动过盾」「首选/默认/降权」 | 纯运维控制台词汇 |
| 追更错误卡 | 「限流/降级 · copymanga」「连接超时 (ETIMEDOUT)，已连续 3 次同步失败」「一键找替代源」 | `ETIMEDOUT` 是 errno，用户不需要知道 |
| 设置页 | 「气泡坐标直出 + 跨页术语一致 + 本地 SQLite 缓存」「Gemini 原生 API / OpenAI 兼容 API」「已配置 sk-••••3f2a」 | 把实现细节（SQLite、坐标直出）当卖点写给了读者 |
| 详情页 | 「COMICINFO.XML 元数据档案」「含 2 处标注跨页」「B6 单行本」「Media Do 正版」「换源迁移」「本书术语表」 | 图书编目系统，不是书房 |

**原则：不是删掉功能，而是把工程词收进「渐进披露」——表层用人话，细节藏进二级。** C 端产品不是没这些能力，而是不让读者看到管道。

### C. 视觉与交互层 —— 缺「体温」

**C1. 空状态是「灰色告示牌」。**
`base.css:.empty-state` = 灰色卡片 + 一个 56px 灰色圆角方块里放个线条图标 + 文字。追更空态「暂无追更新章节」、搜索空态「暂无搜索结果」——冷的、官方的、像「暂无数据」的报表。C 端空态是品牌性格的展示位（编辑感插画 + 有温度的句子）。

**C2. 收藏/书签没有「发生感」。**
Threads 的粒子迸发在这里是：点个心，心换个填充色，完。下载完成、章节读完、卷册完结——**全部没有庆祝时刻**。读完整本漫画这种情感高点，界面毫无反应。这是 C 端与 B 端最大的分水岭：B 端记录状态，C 端**分享你的情绪**。

**C3. 系列合集卡是「静态一坨」。**
`series-cover-stack::before` 只是封面后面垫了张偏移的色块假装厚度。对比 recent.design 的「文件夹扇形展开」——我们的系列卡完全可以让各卷封面在展开时呈弧线扇出，把「合集」变成「一叠有生命的卷册」。

**C4. 详情页操作区是「按钮批发市场」。**
截图实证：`继续阅读(黑)` / `换源迁移` / `本书术语表` / `角色人设` / `AI 前情提要(防剧透)` / `移入回收站(红)` —— 六个按钮两个色阶平铺，「移入回收站」这种低频破坏性操作和「继续阅读」挤在同一视觉层。B 端特色：功能全平铺；C 端做法：一个主 CTA + 其余收进溢出菜单/二级。

**C5. 评分与标签是「表单控件」不是「情感表达」。**
五颗空心星 + 「未评分」三个字 + 「0/200」字数统计，像问卷星。「在读/想看/已读完/搁置」四个灰 pill 像工单状态机。

**C6. 主题切换是「硬切」。**
点主题 swatch，`data-theme` 属性一换，全屏瞬间跳色。C 端应该有一层「柔纱过渡」（全屏薄纱 veil 淡入淡出），让光线像真实世界一样缓缓变化。

**C7. 封面是「死图」。**
v7.3 已加了 hover 上浮与氛围柔焦（好底子），但仍是「静态贴图」：没有按 touch 时的丝绸光泽（specular sheen）划过、没有环境光从封面主色「呼吸」出来、进度只是细线没有「织带/书签」的物件感。

**C8. 追更/历史是「流水账列表」。**
时间线没有编辑感排版（日期分组的大字标题、留白节奏），错误卡和正常条目用几乎相同的视觉重量，读者要自己做信息分拣。

**C9. 阅读器 HUD 进出场是「淡入淡出」，不是「有质量的浮层」。**
有 `readerNextPillIn` 进场动画（好底子），但页码 pill 不会随进度微变形、书签/完成没有触觉瞬间、放大镜与 AI 翻译没有「呼吸光环」预示其活跃。

### D. 诊断总纲

> **B 端产品回答「功能在不在」，C 端产品回答「用起来爽不爽」。**
> 页间现状：功能密度已经是 A 级，但每一次交互都「只有结果、没有过程」；每一处文案都「向系统解释、不向读者说话」；每一个情感高点都「被默默记录，而非被共同庆祝」。v7.5 的全部工作就是把「结果导向的工具」翻译成「过程有戏的艺术品」。

---

## 第三部分 · v7.5「从工具到艺术品」完整改造方案

设计哲学锚点（三句话，贯穿所有条目）：

1. **界面是一块连续的物理表面**——任何东西的出现/消失/移动都有空间因果关系（东西从哪里来、到哪里去）。
2. **动效频率与操作频率成反比**（beUI 第 1 定律）——高频操作近乎瞬时，罕见时刻才配编排。
3. **先有人话，再有参数**——表层永远是读者的语言，工程词收进渐进披露。

以下 13 条改造（U1–U13），每条含：设计意图 / 参考出处 / 具体落地（精确到文件与 CSS 技术）/ 验收信号。**全部满足硬约束**：零 3D 书脊/实体书架 gimmick、纯原生 HTML/CSS/ES Modules（无框架无 CDN）、60fps、完整 `prefers-reduced-motion` 回退、≥44px 触控、保留全部既有 DOM 契约。

---

### ⬛ 空间感与过渡动效（地基）

#### U1 · 运动物理引擎与动效令牌升级（一切的地基）

**意图**：把散落各处的 `transition` 收敛成一套有名字的物理语言。
**参考**：beUI motion-patterns 全套（EASE_OUT `[0.16,1,0.3,1]`、时长规范、频率定律、reduced-motion 哲学）。
**落地**：
- `css/tokens.css` 增补运动令牌：
  - `--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1)`（进场，替代部分 `--ease-apple`）
  - `--ease-inout-circ: cubic-bezier(0.77, 0, 0.175, 1)`（同屏位移）
  - `--ease-spring-gentle: cubic-bezier(0.34, 1.4, 0.64, 1)`（轻过冲，仅小型元素：图标、徽章、心形）
  - `--ease-spring-snappy: cubic-bezier(0.5, 1.6, 0.4, 1)`（指示器滑动、计数器跳动）
  - 时长：`--t-press: 120ms` / `--t-pop: 180ms` / `--t-view: 300ms` / `--t-sheet: 380ms` / `--t-hero: 520ms`
- 新建 `js/motion.js`（<150 行，零依赖）：导出
  - `springTo(el, prop, target, {stiffness, damping})` —— 手写 rAF 弹簧积分器（用于拖拽类手势跟随，CSS 做不到的连续物理）
  - `staggerIn(container, selector, {dx/dy/delay/step})` —— 统一错峰入场
  - `prefersReducedMotion()` —— 单一事实来源
  - `morphPill(fromRect, toRect)` —— 供 U2/U9 指示器滑动复用
- **reduced-motion 回退**：`@media (prefers-reduced-motion: reduce)` 下，所有位移/过冲/视差归零，但**保留 opacity/color 过渡**（beUI：keep meaning, remove travel）。
**验收**：切视图/弹层/点按在慢放下符合「120/180/300/380/520」节奏表；开 reduced-motion 后无位移但仍有淡入淡出。

#### U2 · 底部导航「磁性液态指示器」

**意图**：C 端签名细节第一名。当前激活态是死高亮；改成**一颗真正的液态胶囊在五个 tab 间滑行**。
**参考**：60fps「Spring Physics / Morph / Tabs」语义场；Airbnb tab 激活态位移。
**落地**：
- `shell.css`：`.bottom-nav` 内新增**单一共享** `.nav-liquid-pill`（`position:absolute`，圆角 pill，`background: var(--accent-soft)` + 内高光 + 柔影），位于所有 item 之下（z-index）。
- `js/app.js`：`renderNavigation()` 后，用 `morphPill()` 把 pill 从「上一个激活 item 的 getBoundingClientRect」弹簧插值到「新激活 item」——**横向位移用 FLIP**（先记录在旧位置的 transform，再瞬移到新位置并 release），宽度随目标 item 自适应（液体的「形变」感：滑动中段宽略拉伸 `scaleX(1.15)`，到位后回弹归一，这就是「液态」的 80% 成本 20% 效果）。
- 激活 icon 自身：scale `1→1.12→1` 轻弹 + 颜色从 `ink-2` 渐变到 `accent-text`；未激活 icon 微降饱和。
- badge（未读计数）：用 `--ease-spring-snappy` 做数字跳动（参考 Threads counter spring）。
- 横屏 `.sidebar-nav` 同理：激活项左侧加一根 3px 液态指示条上下滑动。
- reduced-motion：pill 瞬移，仅做 color/opacity 过渡。
**验收**：慢放下 pill 从旧 tab 流到新 tab 且中段有形变；60fps 无掉帧（transform/opacity only，绝不触发布局）。

#### U3 · 视图间「编辑级转场编排」

**意图**：消灭「网页刷新感」。
**参考**：beUI「Content swap：let the old content leave faster than the new content arrives. Keep travel to a few pixels」+「AVOID large page-like transitions for tabs」。
**落地**（`js/app.js` + `css/shell.css`，不动 DOM 契约）：
- **Tab 平级切换**（书库↔追更↔探索↔设置）：旧视图 `opacity 1→0 + translateY(4px)`（140ms out），新视图 `opacity 0→1 + translateY(8px→0)`（220ms in，`--ease-out-expo`），**新内容区主列表错峰入场**（`staggerIn`，每张卡片 12px 上滑 + 淡入，卡片间 step 30ms，最多前 12 张参与，其余直接显示——参考 Airbnb staggered slide/fade）。
- **进入详情页**（空间上「深入一层」）：书库网格**向后退**（`scale(0.97) + opacity 0.6 + blur(2px)`，像 iOS 的 depth），详情从下方 24px 升起来；返回时镜像。封面可作共享元素锚点：点击的那张封面做一次轻 FLIP 放大进入详情 hero 位（纯 2D transform，非 3D gimmick）。
- **方向感**：前进（书库→详情）用「升入」，后退（详情→书库）用「降回」，绝不两个方向用同一动画。
- 关键实现约束：转场期间用 `pointer-events:none` 防双击穿透；所有动画只对 transform/opacity。
**验收**：820×1180 下连续切 5 个 tab 无掉帧、无闪烁；详情进出有明确纵深方向感。

#### U4 · 模态重生为「有纵深的弹簧 Sheet」

**意图**：从「网页弹窗」到「原生 Sheet」。
**参考**：beUI bottom-sheet（Vaul 式 snap points + 拖拽惯性）；iOS sheet 的 scale-back。
**落地**（`css/base.css` + `js/state.js` 的 `openModal/closeModal` 内部，不改其签名与 DOM 契约）：
- **退场动画**：`closeModal()` 不再直接 `innerHTML=''`，而是先给 backdrop 加 `.is-closing`（panel `translateY` 滑出 + backdrop 淡出，300ms），动画结束后再清空。这是当前最刺眼的断裂，成本最低收益最大。
- **背景纵深**：打开模态时给 `.app-shell` / `.main-viewport` 加 `.is-sheet-present` —— `transform: scale(0.965)` + `border-radius` 浮现 + 微暗化，**整个背后的世界缩小退后**（iOS 标志性纵深）；关闭时还原。纯 2D，合规。
- **拖拽关闭**：sheet 顶部加 44px 隐形抓取热区 + 可视化小抓手（grabber 横条）。`motion.js` 的 `springTo` 接手触摸跟随：手指拖动时 panel `translateY` 1:1 跟随，松手按速度+位移决定「弹回原位」或「加速甩出关闭」，过冲用真实弹簧积分。
- **snap points**：高内容模态（如网络中心）支持半开(60%)/全开(92%)两档，拖拽惯性吸附。
- 列表型模态内容错峰入场（staggerIn）。
- reduced-motion：拖拽仍可用（那是手势不是装饰），但弹簧改线性、scale-back 关闭。
**验收**：开/关模态双向都有 300–380ms 连贯动画；背景有可见的 scale-back；半开 sheet 可拖拽甩动关闭。

#### U5 · Toast 进化为「有语义的活物」

**意图**：让反馈有性格。
**参考**：beUI animated-toast-stack（堆叠+滑走）、「Semantic icon motion: let the icon imitate its real action」。
**落地**（`css/base.css` + `js/state.js` `showToast` 内部实现）：
- 进场：`--ease-spring-gentle` 轻过冲弹入（而非线性浮入）。
- **语义图标动效**：成功 toast 的 ✓ 用 `stroke-dashoffset` 描边画出（draw-in）；失败 toast 图标轻摇（wiggle，单次、克制）；导入/下载完成的图标做「下落归位」。
- 多条堆叠：后来的把先前的向上顶开并缩小压暗（层叠纵深），而不是简单纵向排队。
- 支持滑动滑走（横滑 dismiss，复用 U4 的拖拽物理）。
- 关键动作（导入完成/下载完成/翻译完成）联动 `bridge.haptic('success')`（桥已存在，只需调用）。
- reduced-motion：去位移/过冲/描边动画，保留淡入淡出与色彩。
**验收**：成功 toast 能看到 ✓ 被「画出来」；连发 3 条 toast 呈层叠而非排队。

---

### ⬛ 书库 C 端「第一眼惊艳」

#### U6 · 时间感知的编辑级书库头

**意图**：书库是用户每天第一眼。现在是「书库 / 24 本藏书 · 回收站 2 本」+ 五个功能按钮——B 端台账。改成「有体温的编辑头版」。
**参考**：Apple Books 的问候克制 + Things/Craft 的编辑排版。
**落地**（`js/views/library.js` 头部渲染 + `css/library.css`）：
- **时间感知问候**：按本地时段生成主标题——凌晨「夜深了」/ 早晨「早安」/ 午后「午后正好」/ 傍晚「晚上好」，副标题一句有阅读温度的话（如「芙莉莲还差 12 页读完这一卷」「有 3 本在等你回来」），数据来自既有 `last_read_at`/`current_page`，**纯前端计算，零新 API**。无阅读记录时退化为诗意通用句（「今天想读点什么？」）。
- 「N 本藏书 · 回收站 N」这类台账信息**降级**为副标题末尾的小字或收进 overflow。
- **头部降噪**：`导入`/`Wi-Fi 传书`/`多选`/回收站/私密书房 五个动作收编——主按钮只留「导入」（或干脆一个 `+` 溢出菜单），其余进 overflow pills。触控热区仍 ≥44px。
- 排版：问候用 `--text-large-title` 大字 + 编辑感字距，与正文呼吸间距加大（`--sp-8`）。
**验收**：不同时段打开书库问候语不同且数据准确；头部按钮 ≤2 个主视觉。

#### U7 · 会呼吸的活封面

**意图**：封面是漫画阅读器的灵魂物件，不能是死图。
**参考**：60fps「Shimmer/Reveal/Idle Animation」；Google Photos 柔焦背景；Revolut 环境色 morph。
**落地**（`css/library.css` + 轻量 JS，全部 GPU 友好的 transform/opacity/filter）：
- **环境光呼吸**：复用 v7.3 已落地的封面主色提取基建（`detail.js` 里已有 canvas 32×32 取色 → `--detail-accent-rgb` 的成熟实现，抽成共享 util），让每张封面卡片下方/后方有一层极低透明度（4–8%）的主色柔光晕，**静止时极缓慢明灭**（8s+ 周期，像呼吸；reduced-motion 关闭）。
- **丝绸光泽**：手指按压/hover 时，一道极细的镜面高光（`linear-gradient` 斜向 sheen，`mix-blend-mode: overlay`，30% 透明）从封面左上滑到右下（500ms 一次，不循环）——「摸到书皮」的触觉联想。
- **进度织带化**：底部的进度细线升级为「缎带」质感——读过的部分用主色渐变填充 + 右端有一点缎带切口的光影细节；接近读完（>90%）时缎带尾端微微翘起发光，预告「快读完了」。
- **悬浮**：保留 v7.3 的 `translateY(-2px)` 上浮，但配合阴影从 `--shadow-cover` 到 `--shadow-cover-hover` 的过渡，让「浮起」有重量感。
- 严格零 3D：不旋转、不透视、不厚度，全是 2D 光影。
**验收**：静止时封面有极克制的呼吸光晕；按压有丝绸光泽划过；进度呈织带而非细线。

#### U8 · 收藏心形迸发 + 系列扇形展开（玩具感双星）

**意图**：两个「哇」时刻，都是低频高情感操作，配得上编排（符合频率定律）。
**参考**：Threads「floral particle burst and dynamic counter spring」（实读）；recent.design「Folder Open Interaction — 内容如纸牌扇形展开」（实读）。
**落地**：
- **心形迸发**（`detail.js` / `library.js` 收藏动作 + 新 `css` 片段 + `motion.js` 粒子util）：
  点收藏瞬间，心形 `scale(1→1.35→0.9→1)` 弹簧跳动，同时从中心迸发 **8–12 个微型粒子**（心形/星点/花瓣形，主色+暖白双色），沿辐射方向飞出 24–40px 并淡出（各粒子随机错峰 0–80ms）。**全程 600ms 内结束**，粒子用 `transform+opacity` 的伪元素或一次性 absolute span，动画结束即移除 DOM（不积垃圾）。取消收藏无粒子、仅回落。`bridge.haptic('light')` 联动。
- **系列扇形展开**（`library.js` 系列卡 + `library.css`）：
  点击系列合集卡，各卷封面**从堆叠态以弧线扇出**——每张以左下为原点 `rotate(i * 4deg) translateX(i * 18px)` 错峰展开（stagger 40ms），像把一叠卷册在桌上推开。收起时反向归位。展开的卷册可直接点入对应卷详情。zero-3D：纯 2D rotate/translate。
- reduced-motion：心形仅变色+ instant 填充；系列直接展开列表无扇形动画。
**验收**：点收藏有可见粒子迸发与心形弹簧；系列卡展开能看到卷册呈弧线铺开。

---

### ⬛ 阅读器「沉浸小巧思」

#### U9 · 页码 Pill 微变形 + 缎带书签弹出

**意图**：阅读器里唯一常驻 UI（页码）应该是「活的」。
**参考**：60fps「Morph/Counter」；recent「Save Button Film Peel」的启封隐喻。
**落地**（`css/reader.css` + `js/views/reader*.js`）：
- **页码 pill 微变形**：翻页时页码 pill 的内容数字用弹簧更新，pill 宽度随位数（如「9/178」→「10/178」）平滑伸缩（`--ease-spring-snappy`），像呼吸而非跳变。进度推进到关键节点（25/50/75/100%）时 pill 边缘闪过一次极淡的主色微光。
- **书签缎带弹出**：加书签瞬间，一小段缎带从页面顶边「落」进来卡住（`translateY(-100%)→0` + 末端轻摆，像真实缎带被夹进书页），再优雅收回为角落标记——呼应 recent 的「撕膜启封」物件感（2D 化）。
- 翻页本身**保持零装饰**（高频操作，频率定律），所有巧思都在「低频标记时刻」。
- reduced-motion：数字直接更新，缎带瞬时显现。
**验收**：翻页时页码 pill 平滑伸缩；加书签有可见的缎带落入瞬间。

#### U10 · 读完一卷的「温暖庆祝时刻」

**意图**：这是全产品情感最高点，现在完全静默。C 端必须在这里和用户一起高兴。
**参考**：60fps「Success State/Reward/Confetti」语义场；频率定律（读完一卷是罕见时刻，配编排）。
**落地**（`js/views/reader.js` 完成逻辑 + `css/reader.css`）：
- 读完一整卷/一整本的最后一页翻过时：页面中央浮现一枚**温暖水墨印章式圆章**（「读完」/卷名，手写感 SVG），带极细腻的**金粉微粒**（非五彩纸屑，是克制的暖金/主色微粒，8–16 颗，缓慢飘落 1.2s）+ 一圈柔和光晕扩散。
- 随后章底轻轻推出「下一卷在书库等你 / 回到书库 / 写下一句读后感」的温润选项（不是冷冰冰的按钮列表）。
- 全程 ≤1.8s，可点任意处跳过，绝不阻塞。
- `bridge.haptic('success')` 联动。
- reduced-motion：章与文字淡入，无粒子飘落。
**验收**：读完最后一页出现印章+暖金微粒时刻；不阻塞、可跳过；reduced-motion 下仅淡入。

#### U11 · HUD 弹簧浮层 + AI 翻译/放大镜呼吸光环

**意图**：阅读器的工具层该像「浮在纸面上的玻璃」，而非「贴上去的塑料片」。
**参考**：60fps「Idle Animation/Glow/Pulse」。
**落地**（`css/reader.css` + `reader-controls.js`/`reader-loupe.js`/`translate-overlay.js`）：
- HUD（顶栏/底栏）进场：`--ease-spring-gentle` 带轻过冲浮入（而非线性淡入），退场干脆利落（进场有质量、退场不拖泥）。
- **AI 翻译激活时**：翻译叠层控件周围有一圈「呼吸光环」（主色，2–3s 周期的柔和明灭，像 Siri/智能助理的待命态），提示「它在工作」；放大镜 loupe 激活时镜头边缘有同族微光。
- 光环只用 opacity/box-shadow 脉动，GPU 友好。
- reduced-motion：光环静态常亮不脉动。
**验收**：HUD 入场有弹簧质感；AI 翻译激活时有可见的呼吸光环。

---

### ⬛ 详情 / 探索 / 追更 / 设置「去 B 端化」

#### U12 · 文案人性化革命（成本最低、收益最大）

**意图**：把工程词全部收进渐进披露，表层说人话。**功能零删减**，只是换层皮。
**落地**（纯文案，`library.js`/`detail.js`/`discover.js`/`updates.js`/`settings.js`/`discover-network.js` 的字符串，零逻辑改动）。对照表：

| 位置 | 现状（B 端） | 改为（C 端） |
|---|---|---|
| 探索副标题 | 四大漫画源生态统一中心 · Aidoku/Mihon(Suwayomi)/JS扩展源/OPDS | 「搜一次，找遍所有地方」 |
| 并发搜书按钮 | 并发搜书 | 「搜遍全库」 |
| 网络与选优 | 网络与选优 / 选优中心 | 「网络与偏好」/ 详情页内再展开「源健康与加速」 |
| 智能选优(92分) 86ms 成功率99% | 同款 | 表层只显「推荐 · Komiic」+ 一枚质感徽章；分数/延迟/成功率收进「为什么推荐它？」的展开二级 |
| 设为首选/直达/降权 | 同款 | 「优先用它」/「打开」/「少用」（降权藏二级） |
| ETIMEDOUT 已连续3次同步失败 | 同款 | 「拷贝漫画暂时连不上，已自动重试」+ 次级小字「查看详情」展开技术原因 |
| 一键全源测速体检 | 同款 | 「检查所有来源状态」 |
| CF自动过盾 / 前往过盾 | 同款 | 「需要验证一下」/「去完成验证」 |
| 气泡坐标直出+跨页术语+SQLite缓存 | 同款 | 「翻译更准确，越看越通顺」（技术细节进「了解原理」折叠） |
| COMICINFO.XML 元数据档案 | 同款 | 「关于这本书」 |
| 换源迁移 / 本书术语表 | 同款 | 收进二级菜单，主区只留「继续阅读」 |
| 移入回收站（与主CTA同层） | 同款 | 收进溢出菜单最底部 |
- 详情页操作区重排：一个主 CTA（继续阅读，黑色大按钮）+ 心形收藏 + 一个 `···` 溢出（装其余全部），其余平铺按钮消灭。
- 评分五颗星：选中时星有弹簧填入动画 + 「未评分/0·200」这类表单腔改成「读后感觉如何？」。
**验收**：五张主界面截图全文检索，不再出现「并发/选优/降权/过盾/ETIMEDOUT/SQLite/直出」等工程词于表层。

#### U13 · 主题柔纱过渡 + 分段控件滑动指示 + 编辑感空状态 + 下载进度环

四个中等体量的抛光打包（避免过度拆碎）：

- **13a 主题柔纱过渡**（`settings.js` 主题切换 + `css`）：切换主题瞬间，一层全屏「柔纱 veil」（`position:fixed` 全屏 div，新主题底色）从透明淡入覆盖全屏（180ms），在其掩护下完成 `data-theme` 切换，再淡出揭开（220ms）——像光线缓缓变化，而非跳帧。零布局抖动。
- **13b 分段控件滑动指示器**（`css` + 复用 U2 的 `morphPill`）：所有 `.segmented`（书库网格/列表、原图/译文/双语、追更/历史）的激活 pill 改为共享滑动指示器，逻辑与底部导航同源——全 App 的「开关/分段/Tab」用同一套液态语言，这是「一个连续物理表面」哲学的直接体现。
- **13c 编辑感 SVG 空状态**（`css/base.css` + 各 view 的 `empty-state` HTML）：废弃「灰方块+线条图标」。为四个核心空态各画一幅**手绘感线条+淡彩**的 SVG 插画（inline SVG，零外部资源）：
  - 空书库：一本摊开的书 + 一片飘落的叶子/书签
  - 无搜索结果：放大镜下一片空 + 飘散的省略号
  - 无追更：一杯冒着热气的茶 + 合上的书（「养肥再看」的惬意）
  - 私密书房为空：一本带缎带的闭合的书
  配温暖文案（如「书架还空着，等第一本住进来」）。插画带极缓慢的「呼吸浮动」（6s 上下 4px，reduced-motion 关闭）。
- **13d 下载进度环 + 完成触觉**（`detail.js`/阅读器离线下载 + `css`）：下载中封面上的进度用**圆环**（SVG `stroke-dashoffset` 描边填充）而非百分数；下载完成瞬间环满 → 打一个描边绘制的 ✓ → 轻弹消失 + `haptic('success')`。
**验收**：切主题有柔纱过渡；分段控件指示器会滑动；四个空态各有手绘插画；下载进度呈圆环且完成有 ✓ 与触感。

---

## 分包实施建议（2 条干净、零重叠的工作流）

按「文件所有权不重叠」原则切成两条，**可并行开发、互不阻塞**。（原设想三条，但庆祝/阅读器与书库共享 `motion.js` 粒子与弹簧，合并进 C 更干净。）

### 📦 Workstream A —— 「骨架与物理」地基包

**一句话**：先把整个应用的「物理引擎与转场骨架」立起来，所有视图受益。
**覆盖条目**：U1（运动引擎+令牌）、U2（液态导航）、U3（视图转场）、U4（弹簧 Sheet）、U5（Toast 语义）、U13a（主题柔纱）、U13b（分段滑动指示器）
**文件所有权**（这些文件 A 独占，C 不碰）：
- `css/tokens.css`（增运动令牌）
- `css/base.css`（模态/Toast/分段/空态基座）
- `css/shell.css`（底部导航液态 pill、侧栏、视图转场）
- **新建 `js/motion.js`**（弹簧/stagger/morphPill/reduced-motion）
- `js/app.js`（导航渲染接入液态 pill、视图转场钩子）
- `js/state.js`（`closeModal` 退场、`openModal` scale-back 类、`showToast` 语义化）
- `js/views/settings.js`（仅主题柔纱过渡 hook + 分段控件接入；**不动文案**）
**不碰**：`library/detail/discover/updates/reader/translate` 系列视图文件。
**验收门禁**：五 tab 切换液态滑动 60fps；模态双向弹簧 + 背景 scale-back；主题柔纱过渡；reduced-motion 全回退合规。

### 📦 Workstream C —— 「书库·阅读·情感」内容包（依赖 A 的 motion.js）

**一句话**：在 A 打好的物理地基上，给具体内容视图注入玩具感与情感。
**覆盖条目**：U6（书库问候头）、U7（活封面）、U8（心形迸发+系列扇形）、U9（页码 pill+书签缎带）、U10（读完庆祝）、U11（HUD+呼吸光环）、U12（文案人性化）、U13c（编辑感空状态）、U13d（下载进度环）
**文件所有权**（C 独占，A 不碰）：
- `css/library.css`、`css/reader.css`、`css/discover.css`、`css/settings.css`（文案相关控件样式）、`css/translate.css`（呼吸光环）
- `js/views/library.js`（+library-flow/moments/vault/history）、`js/views/detail.js`（+detail-archive/batch）、`js/views/discover.js`（+discover-network）、`js/views/updates.js`、`js/views/reader.js`（+reader-ambient/controls/enhance/loupe/autoread/focus）、`js/views/settings.js`（仅文案）、`js/views/translate-*.js`（呼吸光环）
**唯一接口**：C 复用 A 的 `js/motion.js` 导出（springTo/staggerIn/morphPill/粒子util/haptic 封装），**不得修改** motion.js，需要扩展就向 A 提需求。
**验收门禁**：书库问候随时间变化；封面呼吸+丝绸光泽；收藏粒子迸发；系列扇形展开；读完有庆祝时刻；表层文案零工程词；四个空态有插画。

**实施顺序**：A 先行（约 60% 工作量），C 在 A 的 `motion.js` 稳定后跟进。若必须并行，C 可先以占位 util 开发、A 完成后对齐接口。

---

## 全局红线（每条改造都必须遵守）

1. **性能**：所有动效只用 `transform` / `opacity` / `filter`，禁用任何触发 layout 的动画属性；粒子/标签动画结束即清理 DOM；目标恒定 60fps。
2. **prefers-reduced-motion**：不是「全删动画」，而是「去位移/过冲/视差/粒子，保留 opacity/color 过渡」（beUI 哲学），逐个动效都已注明回退态。
3. **零 3D gimmick**：扇形展开/封面 FLIP/scale-back 全是 2D transform，绝无透视厚度/书脊/实体书架。
4. **零框架/CDN**：弹簧物理手写 rAF（`motion.js` <150 行），不引入 framer-motion/任何外部库。
5. **DOM 契约**：所有既有 ID / `data-action` / `data-book-id` 等选择器原样保留，新动效只通过新增 class/伪元素/轻量包装挂载。
6. **触控**：任何新增交互热区 ≥44px。

---

*蓝图完。下一步可把 Workstream A / C 分别派给开发线程执行。*
