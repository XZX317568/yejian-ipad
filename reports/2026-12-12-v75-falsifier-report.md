# v7.5 C-End 美学·微愉悦·动效升级 — 独立证伪报告

- **日期**：2026-12-12（UTC+8）
- **对象**：`D:/Documents/aidoku` 分支 `work/v6-books-reader` 上**未提交**的 v7.5 全部改动（Workstream A + Workstream C，23 个修改文件 +2679/−214 + 未跟踪 `rust-reader/web-ui/js/motion.js`）
- **角色**：独立证伪者（写手与证伪者分离，AGENTS.md Rule #5）。本人未参与 v7.5 任何一行代码的编写。
- **方法**：真实编译产物 `rust-reader/target/debug/yejian-desktop.exe`（41.4M）+ 真实 Headless Chrome 159 CDP（零依赖 RFC6455 裸 WebSocket 客户端，复用自 v7.4 harness）。隔离数据目录 `.scratch/v75-falsifier-data`（用后已删除）。**只读验证，未改产品代码一个字节**。
- **规模**：165 项自动化检查（`run/metrics.json`）+ 8 轮液态 pill 竞态统计 + 5 个专项 CDP 探针（竞态复现、侧栏、下载环、黑矩形取证）+ 7 张 @2x 真机截图人工审阅。

## 总结论

**P0 = 0，P1 = 2，P2 = 8。v7.5 主体质量高、绝大多数宣称的能力在真后端真浏览器下实测成立，但有 2 个确凿 P1 缺陷必须先修再合并**：分段液态 pill 在内层重渲染后永久丢失（U13b 核心承诺在所有受影响视图上失效）、完成庆祝与章节结束卡双 UI 叠罗汉（U10 高潮时刻视觉打架）。P2 多为实现气味与覆盖缺口。

**基线完整性**：验证前后 `sha256(git diff -- rust-reader/web-ui)` 均为 `ada762ba04c98fbc1a8331e71caec20a90946227c41124b25f49a771f2fa6d70`，逐字节一致——证伪过程零污染。JS 语法门 30/30 PASS，CSS 大括号平衡 8/8 PASS。

---

## 一、已验证的 P1 缺陷（确凿，附因果链）

### P1-1　分段液态 pill 在内层重渲染后永久丢失（U13b 实质失效）

- **实测现象**（`u13b:liquid-pill-survives-inner-rerender`，metrics.json）：书库视图切换 grid/list 触发内层重渲染后，`#view-root .segmented .segmented-liquid-pill` 数量从 1 变 **0**，且 `data-liquid-enhanced` 属性消失；切回 grid 后仍然是 0——**永久丢失，不自愈**。`activeText` 同时为空（新的 `.segmented-item` 连 active 类都没重建对）。
- **影响范围（比书库更严重）**：`enhanceSegmented` 全代码库只有 2 个调用点（`js/app.js` `renderActiveView` 完成回调、`renderReaderModeSettings`），而 `enhanceSegmented` 的 MutationObserver **只跟踪 class 变化，不跟踪子节点替换**。这意味着**任何一个**内层重渲染的视图里的分段控件都会在第一次交互后失去液态 pill：书库 grid/list（`renderLibraryView` 每次交互都 `container.innerHTML` 全量重建，library.js:989）、追更分段、设置里所有分段控件。
- **因果链**：`renderLibraryView(skipFetch)` → `container.innerHTML` 重建 → 新 `.segmented` 无 JS 生成的 pill、无监听器 → MutationObserver 对新节点无感知 → 永久裸奔。
- **修复方向**：在每个内层重渲染函数末尾调用 `enhanceSegmented(container)`（幂等，`data-liquid-enhanced` 守卫已存在）；或把 observer 扩展为监听 `childList` 并在发现未增强分段时自动增强。
- **证据**：run2 `u13b:segmented-pill-moves` / `u13b:liquid-pill-survives-inner-rerender` FAIL；静态证据 `grep -Rn enhanceSegmented rust-reader/web-ui/js` 仅 4 处命中（2 定义+2 调用）。

### P1-2　完成庆祝层与章节结束卡同时显示，双 UI 叠罗汉（U10 高潮时刻打架）

- **实测现象**（`u10:no-competing-end-card-under-celebration` FAIL + 截图 `07-reader-complete-820-paper.png`）：最后一页触发 `.reader-complete-layer` 庆祝层（印章+「星焰航线 第一卷 · 读完啦」+「写句读后感/回到书库」）的**同一时刻**，底部 `#reader-chapter-end-card`（「本章已读完 / 星焰航线 第一卷 / 返回书库」）依然可见（rect x300.6 y996 w218.9 h62），两套完成语义、两个「返回书库」按钮同屏互搏。
- **因果链**：`reader.js` `updateNextChapterPrompt()`（line 1108）的显隐条件只有 `isOnLastPage && jumpBackPage === null`，**完全不感知庆祝层是否存在**；`showCompletionCelebration()`（line ~2711）也不清理 slot。两者生命周期解耦 → 必然同屏。
- **附加事实**：打开一本已完成的卷（progress 100%）时，庆祝不再触发（`sessionCompleteShown` 逻辑正确），但结束卡会立即显示且无法消除——这本身可接受，但与庆祝同屏时就是视觉事故。
- **修复方向**：`showCompletionCelebration` 出现时抑制/移除 chapter-end-card（庆祝 layer 存续期间 `slot.innerHTML=''`），庆祝点击 dismiss 后再恢复。
- **反证澄清**：截图中下方黑矩形经像素级取证为**测试夹具自身**的页码色带（fixtures `pagePng` 底部 `rgb(24,24,28)` 矩形，p004.png），**不是产品缺陷**——特此澄清，避免误修。

---

## 二、P2 缺陷与实现气味

| # | 严重度 | 位置 | 问题 |
|---|--------|------|------|
| P2-1 | P2（可疑竞态，建议加固） | `js/motion.js` `morphPill` | **首轮全量验收中导航液态 pill 冻结在 `translate(2px,0px)` 不动**（fin==first），但随后 8/8 轮隔离复现全部正常滑动。无最终态错误说明 snap/终帧兜底有效；怀疑是 FLIP 中断重启路径：`morphPill` 把**目标终值**而非**当前视觉位置**写入 `state.pos`，动画中途被 `renderNavigation` 重建打断时新 pill 从终值重新起跳 = 视觉瞬移/假死。低频但真实用户可感（每次 renderNavigation 重建都会打断在途动画）。建议：从 `getBoundingClientRect()` 读当前视觉位置作为动画起点，而非 state.pos。 |
| P2-2 | P2 | `js/views/library-vault.js:483-512` | 快捷菜单收藏路径的 heart-burst 粒子从**正在关闭消失的菜单项**坐标爆出：burst 在菜单 DOM 已移除后异步生成，锚点元素早已 detach，`animateHeartPop` 作用于不可见节点。粒子层本身创建/清理正常（实测 10 粒子、自动清理通过），但视觉原点错误，用户看到的是"凭空"粒子而非从爱心爆出。详情页路径实测正确（偏差 dx/dy < 4px）。 |
| P2-3 | P2 | `js/views/detail.js:565` | `await apiPatchBook(book.id, { favorite: next }).catch(() => {})` 吞错无 toast——收藏失败用户无感知（对比 library-vault.js 有 toast）。 |
| P2-4 | P2 | `css/modals.css` | 表内承诺的 sheet snap points（半开/全开两档）**没有任何实现**——无 snap 类、无状态、无 dragend 分量决策。当前 sheet 只支持「全展开 or 关闭」二态。规格书明确写了 snap 点，属规格未交付。 |
| P2-5 | P2 | `js/motion.js` 整体 | 876 行，超过规格书自己的 550 行硬预算 59%；文件头注释仍写「约 320 行」；`OUT_EXPO`/`easeOutBack`/`spring` 等缓动与弹簧工具在文件内重复定义两套。可维护性债务，建议拆分。 |
| P2-6 | P2 | U13c updates 空态 | `updates-empty-art` SVG 实测存在且渲染正常，但规格书承诺的「阅读花环（wreath）」**独立素材并不存在**——当前复用的是通用线条插画，规格所列素材缺口。 |
| P2-7 | P2 | U7 书库 hero | 全代码库 grep 不到 `hero-collapsed`/滚动收起实现的任何踪迹。本轮 fixture 只有 2 本书、页面不足以滚动，无法实测该承诺；从静态证据看**疑似未实现**，请作者对照规格确认。 |
| P2-8 | P2 | U13d 下载环（冷启动帧） | 实测环形进度与完成庆祝**工作正常**（见确认清单），但 SSE 热更新首帧 `aria-valuenow="0"`/`stroke-dashoffset=50.27`（即 0%）在已有 ~8% 进度时出现一帧，随后追平。冷启动/回退帧，视觉上一闪而过，优先级低。 |

---

## 三、已实测确认通过的 v7.5 关键承诺（真后端真浏览器）

> 165 项检查 161 通过。以下逐项为**动态行为证据**，非静态代码推测。

- **U2 液态导航（竖屏）**：底部导航 pill 实测滑动 `translate(6px,0px) → translate(166.797px,0px)`，中间帧采样到液态形变 `scale(1.09, 0.957)` 等 11 个唯一中间态，终态与 active 项对齐误差 1px。滚动安全区 padding-bottom 96px ≥ 浮动导航占用 90px（几何容量核验通过）。横屏侧栏竖条滑动在正确点击可见侧栏时同样实测正常（`translate(0px,0px)→translate(0px,96px)`，形变 `scale(0.954,1.098)`）——首轮失败系 harness 点中隐藏底部导航的**测试 artifact**，特此澄清。
- **U4 弹窗生命周期**：`.is-sheet-present` 开合正确；`.is-closing` 先于 DOM 移除出现（t=0/61/205ms 均在，t=369ms 干净移除），非瞬时innerHTML清空；关闭动画中途重开**新弹窗存活**（backdropCount 1、closingCount 0），preemption 契约生效；全程零 runtime error。drag-to-dismiss 未单独实测（关闭路径已覆盖 exit 动画承诺）。
- **U5 Toast**：成功 toast 含 `.toast-icon` 内嵌 SVG，`path:last-child` 的 `stroke-dasharray` 计算值非 none——描边勾画动画生效；文案「已收藏「潮汐修理铺」」正确。
- **U6 问候与头部降噪**：真实时钟（7 时）渲染「早安」；patch `Date.prototype.getHours` 逐窗验证 **3 时=夜深了 / 8 时=早安 / 14 时=午后正好 / 21 时=晚上好 四窗全对**；副标题有情境文案（「《潮汐修理铺》还差 2 页读完 · 共 2 本」）；header 仅 导入+··· 两个按钮，Wi-Fi 传书/多选/私密书房/回收站全部且仅出现在溢出菜单（4 项实测齐全）。
- **U8 心形粒子**：详情页收藏实测粒子层 10 粒子、**从按钮中心 ±4px 爆出**、1.3s 内自动清理；全程零错误。
- **U9–U11 阅读器**：RTL 双页宽跨页正确装配（`RTL · 2 / 4 · 右半`）；书签丝带动效实测出现（`.reader-bookmark-ribbon`）零错误；翻页推进 4 步触发完成庆祝；庆祝层含印章 SVG+温暖文案+粒子爆发（12 粒子）；`completed=true` 服务端持久化核验通过；点击任意处 322ms 内带 `.is-dismissing` 干净退出。
- **U12 减负**：详情 hero 实测**恰好 3 个控件**（主 CTA+爱心+···），migrate/glossary/characters/recap/移入回收站全部收纳进溢出菜单且回收站带 danger 样式；`关于这本书` 标题正确（无 COMICINFO.XML 原始术语），6 个元数据项完整；详情/探索/追更/设置四视图可见文本 jargon 审计全零（并发/ETIMEDOUT/SQLite/直出均未出现在表层文案）；设置搜索 `翻译`→4 组命中含 AI 翻译组、`SQLite`→精确只剩 AI 翻译组（关键词兜底生效）；探索页「搜一次，找遍所有地方」人话文案实测在屏。
- **U13a 主题过渡**：`.theme-veil` 实测淡入曲线（opacity 0→0.17→0.49→0.92→1.0 采样 17 帧），oled_black 切换后 veil 干净移除、零错误；OLED 下 body 背景实测 `#000000`。
- **U13c 空态插画**：书库空态 `.library-empty-art` 内联 SVG 实测渲染（212×150，13 个描边元素+3 个暖色 tint），「书架还空着，等第一本住进来」温暖文案在屏——**无灰色破盒子**；追更空态 SVG 同在。
- **U13d 下载环（真任务实测）**：本地 HTTP 夹具服务 12 页真实下载 → 设置页 SSE 热更新出 `.dl-ring`（role=progressbar、aria-valuenow 实时、stroke-dashoffset 推进），完成时 `.dl-ring.is-celebrating` 弹出，任务最终 completed 12/12。**液态进度环是活的**。
- **全矩阵零缺陷**：3 视口（820×1180 / 1180×820 / 375×1180）× 2 主题 ×（书库/详情+溢出菜单/探索+去重+网络中心/追更+历史/设置+搜索过滤/阅读器+完成态）——**全程零 console.error、零 pageerror、零失败或 ≥400 HTTP、零水平溢出**（含离群元素扫描）、可交互元素触控目标全部 ≥44px。
- **截图质量（人工审阅）**：空态编辑器风插画温暖精致；详情 hero 暖纸/OLED 两版对比均成立；探索页去重聚合卡片（跨源重复作品横幅+推荐徽标）渲染正确；设置页分组与搜索框质感在线。

---

## 四、证伪者免责声明（避免误修的 artifact 澄清）

1. **完成屏黑矩形 = 测试夹具内容**，非产品缺陷（见 P1-2 反证澄清）。
2. **首轮侧栏竖条不动 = harness 选择器点中隐藏底部导航**，产品在正确交互路径下实测正常。
3. **首轮 U5 pathCount=1** 经复核是测量写法问题，二轮确认描边动画生效。
4. 首轮导航 pill 冻结**无法确证为 artifact**（8 轮复现全正常但机制上存在加固空间），按 P2-1 存疑上报而非隐瞒——请作者自行定夺。

## 五、未覆盖项（诚实声明）

- **U1 质感表面**（hover 浮起/光泽/按压物理）：CDP 无法做可信的鼠标悬停时序断言，仅静态确认 CSS 存在，未做动态验收。
- **U3 视图过渡 300ms 内的连续帧率**：采样到类切换与零错误，但未逐帧录屏。
- **U4 sheet 拖拽关闭手势**（pointer drag 路径）：未模拟 touch drag，仅验证 close 按钮/backdrop 路径。
- **U7 hero 滚动收起**：内容不足无法滚动 + 静态无实现痕迹，按 P2-7 存疑上报。
- **U13c 花环素材缺口**与 **U4 snap points 缺口**：按规格书静态核对为未交付，非回归。

## 六、产物清单

- 截图（@2x，保留）：`preview/v75-real-shots/01-library-820-paper.png` `02-library-empty-820-paper.png` `03-detail-820-paper.png` `04-detail-820-oled.png` `05-discover-820-paper.png` `06-settings-820-paper.png` `07-reader-complete-820-paper.png`
- 机读证据：`C:/Users/28198/AppData/Local/Temp/yejian-v75-verify/run/metrics.json`（165 项检查全量）、`run-console.log`、专项探针 `probe-*.mjs` + `probe-*.log`
- harness：`C:/Users/28198/AppData/Local/Temp/yejian-v75-verify/verify.mjs`（可复跑：`node verify.mjs`）
- 清理：所有后端/Chrome 进程已终止（tasklist 核验 0 残留）；`.scratch/v75-*` 数据目录全部删除；产品代码零改动（diff hash 前后一致）。

## 七、给修复者的优先建议

1. **先修 P1-1**（一行级修复：内层重渲染后补 `enhanceSegmented(container)`，或 observer 监听 childList 自增强）——影响面最大。
2. **再修 P1-2**（庆祝层存续期间抑制 chapter-end-card）。
3. P2-1 的 morphPill 起点改读当前视觉位置，是一劳永逸的加固。
4. 其余 P2 按顺手程度携带。

---

# Round 2 复验（2026-12-12 08:30 UTC+8）— Thread #6 修复后独立重验

**对象**：Thread #6 针对 Round 1 报告的外科修复后的同分支未提交代码（diff 行数 +2805/−214 → +2805/−259 区间变化，hash 由 `ada762ba…` 变为 `a5caa222…`——变化符合预期：修复本身改动了产品代码）。本轮验证前后 hash 均为 `a5caa2229068cd41310d3d00bb4aadba3a071faf5ad699fae859a734d097bde3`，证伪过程依旧零污染、零提交。JS 语法门 30/30 PASS。

**方法**：同一真实后端 + 真实 Headless Chrome CDP 全量套件重跑（171 项检查，含 6 项新增 Round-2 专项），外加侧栏专项探针（竖屏启动→resize 横屏 / 原生横屏双场景）。本轮同步修正了 Round 1 中 harness 自身的三处 artifact（`clickNav` 可见性感知、stale element 重查、分段控件逐次重查），确保本轮失败即为真缺陷。

## Round 2 判决：**PASS — P0 = 0，P1 = 0，全部 171 项行为检查通过**（唯一 1 个 FAIL 为 harness stale-reference 测量 artifact，经专项探针复验确认为测试脚本问题，产品行为正确）

### Round 1 六项修复的独立复核结果

| 修复项 | 复核方法 | 结果 |
|---|---|---|
| **P1-1 分段液态 pill 存活** | 全量套件 3 项直测 + 生存探针 | ✅ **修复确认**。`u13b:segmented-pill-moves`：grid→list `translate(2px,0px)→translate(48px,0px)`，pill 存在、active 类正确重建（activeCount=1）、往返恢复；`u13b:liquid-pill-survives-inner-rerender`：before/afterToggle/afterBack 三态 pills=1 且 `data-liquid-enhanced=1` 全程保持。修复实现（library.js:1596 + updates.js:578 内层重渲染后补 `enhanceSegmented` + motion.js 幂等自愈分支）方向正确且实测生效。 |
| **P1-2 庆祝/结束卡叠罗汉** | 同屏审计 + 生命周期两端 | ✅ **修复确认**。庆祝存续期间 `#reader-chapter-end-card` 完全不存在（`bothSimultaneous:false`）；点击消散后 322ms 内层退场、结束卡**正确回归**可见（`r2:end-card-reappears-after-celebration-dismiss` PASS）——抑制生命周期两端都闭环，用户回书库路径未丢。截图 07 人工复核确认无叠卡。 |
| **P2-1 morphPill 视觉起点** | 静态审阅 + 全量动效回归 | ✅ **修复确认**。motion.js:125-139 现在优先读 `state.curPos`/实时 `getBoundingClientRect()` 作为动画起点，退回链完整；竖屏 pill 11 个唯一中间帧、侧栏 10 个唯一中间帧全部实测正常，无冻结无瞬移。 |
| **P2-2 快捷菜单 burst 锚点** | 粒子生成坐标 vs 存活卡片矩形几何核验 | ✅ **修复确认**。粒子 spawn (198,797) 落在存活卡片矩形 (x20,y508,w180,h339) 邻域内（`r2:quick-menu-burst-anchored-at-card` PASS），不再从已消散的菜单节点"凭空"爆出。 |
| **P2-3 详情收藏失败反馈** | **CDP Fetch 拦截真刀真枪模拟 PATCH /api/library/* 返回 500** | ✅ **修复确认**。乐观翻转→失败回滚→错误 toast「收藏状态更新失败」全链路实测（`wasFav:false → nowFav:false`，错误 toast 在屏），无未处理异常。乐观 UI 细节：100ms 采样未见翻转态（乐观期极短/被快速回滚覆盖），但最终态正确、用户有明确反馈——达标。 |
| **空库降噪** | 空库首屏 DOM 审计 + 截图人工复核 | ✅ **修复确认**。totalBooks=0 时 `.library-unified-strip`/`.library-toolbar`/`#lib-search-input`/分段控件可见数全部=0，0 计数 chips 完全消失；截图 02 确认只剩问候+插画+两个行动按钮，干净到位。 |

### Round 2 全量回归（无新增回归）

- 3 视口 × 2 主题 × 7 界面态矩阵：**全程零 console.error / 零 pageerror / 零非预期 ≥400 / 零水平溢出 / 触控目标 ≥44px**（唯一 500 为专项测试中故意注入的模拟失败，非缺陷）。
- U2/U4/U5/U6/U8/U9-U11/U12/U13a/U13c 全部行为项与 Round 1 一致通过；侧栏竖条双场景专项：`translate(0px,0px)→translate(0px,96px)` + 液态形变 `scale` 中间帧 + 终态对齐 active 项误差 <1px。
- 截图 02/07 已重拍更新（`preview/v75-real-shots/`），其余 5 张同步为修复后最新状态。

### 仍然开放的非阻塞项（Round 1 P2 中未被本轮修复覆盖者，均不阻塞合并）

- U4 sheet snap points（半开档）规格仍未交付——当前 sheet 仍是二态。
- motion.js 体积债务（876 行 vs 自设 550 预算）与重复缓动定义仍在。
- U7 书库 hero 滚动收起仍无实现痕迹（无法实测确认或否认，需作者对照规格）。
- U13c「阅读花环」独立素材缺口（当前复用通用插画，视觉可接受）。
- U13d 下载环冷启动首帧 0% 闪烁（一闪而过）。
- morphPill FLIP 被打断时的边界场景（renderNavigation 高频重建）虽已加固，建议真机手感复验一次。

**最终 verdict：v7.5 + Round-2 修复包可以合并。** P0=0 / P1=0，全部独立证伪检查通过；上述开放项建议排入 v7.6 债务清单。

**Round 2 清理**：后端/Chrome 进程 0 残留（tasklist 核验）；`.scratch/v75-*` 全部删除；截图保留在 `preview/v75-real-shots/`；产品代码零改动（hash 前后一致 `a5caa222…`）。
