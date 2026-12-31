# 页间双端重做 · 技术规格总索引

> 规格版本：v1 · 2026-12-26  
> 工作分支：<code>work/yejian-dual-client-reframe</code>  
> 目的：用同一套可核对的产品、架构和验收约束，重新整理 Android 与 iPad 双端；先留下现有版本的真实基线，再判断新实现是否变好。

## 本规格如何生效

每轮开工或恢复：先读 [01 产品目标](01-product-and-platform-scope.md) 和 [14 竞品差距看板](14-product-gaps.md)，运行 `node tools/product-check.mjs`，再读 [10 现状](10-current-state-and-gaps.md)、专题及实现。14 决定优先补什么，10 记录每次验到哪里；阶段收尾按 [09](09-build-test-and-acceptance.md) 复盘。

- 本目录定义新分支的目标与实现契约；<code>AGENTS.md</code>定义执行、安全和协作红线。
- “现状”必须能回指当前分支的源码、测试或报告；旧分支报告只可作为历史证据，不能证明当前版本通过。
- 条款状态使用 **已冻结**、**目标契约**、**现状事实**、**待验证**。没有证据的实现细节标为待验证。
- 实现遇到目标契约缺口时，先修订对应规格并追加到决策页，再实现；不以代码行为反推用户目标。
- 测试夹具只用合成数据。本项目的 <code>app/</code>、<code>artifacts/</code>、真实用户书库和备份目录不属于规格核验的临时工作区。

## 阅读顺序与专题职责

| 顺序 | 文件 | 管什么 |
|---|---|---|
| 1 | [01-product-and-platform-scope.md](01-product-and-platform-scope.md) | 双端产品目标、能力对等、非目标和“变好”的验收口径 |
| 2 | [02-system-architecture.md](02-system-architecture.md) | 进程拓扑、现有 Rust crate、移动端 WebView 壳与职责边界 |
| 3 | [03-rust-and-http-contracts.md](03-rust-and-http-contracts.md) | Rust 模块、现有 HTTP/SSE 入口和目标同步契约入口 |
| 4 | [04-android-client.md](04-android-client.md) | Android 包、生命周期、文件操作、桥接和构建 |
| 5 | [05-ipad-client.md](05-ipad-client.md) | iPad WKWebView、原生桥、布局与模拟器验收 |
| 6 | [06-sources-and-translation.md](06-sources-and-translation.md) | 本地归档、漫画源生态、下载和多模态翻译 |
| 7 | [07-storage-migration-and-backup.md](07-storage-migration-and-backup.md) | 数据目录、SQLite 版本、备份格式、旧数据无损导入 |
| 8 | [08-lan-sync-and-security.md](08-lan-sync-and-security.md) | 设备配对、加密、共享数据、冲突和按需媒体传输 |
| 9 | [09-build-test-and-acceptance.md](09-build-test-and-acceptance.md) | 构建命令、功能门禁、视觉矩阵与独立证伪 |
| 10 | [10-current-state-and-gaps.md](10-current-state-and-gaps.md) | 当前分支盘点、证据状态和差距 |
| 11 | [11-decisions-and-retractions.md](11-decisions-and-retractions.md) | 已冻结决策及被撤回的旧假设 |
| 12 | [12-data-classification-and-migration-matrix.md](12-data-classification-and-migration-matrix.md) | 四个数据容器、同步白名单、密钥和迁移顺序 |
| 13 | [13-sync-wire-schema.md](13-sync-wire-schema.md) | 可直接实现的同步 JSON、状态机、错误码和幂等规则 |
| 14 | [14-product-gaps.md](14-product-gaps.md) | 六项竞品差距、当前主验收、局部待办与产品复盘 |

## 旧文档的地位

旧 <code>docs/工程清单.md</code>、<code>docs/STATE.md</code>、<code>docs/ARCHITECTURE.md</code>、<code>docs/BUILD.md</code>、<code>docs/IMPLEMENTATION.md</code> 和 <code>rust-reader/API_CONTRACT.md</code> 已按 v6/iPad 优先路线撰写。它们保留为历史证据；页首提示会指回本索引，不再充当新分支的目标规格。

<code>app/</code> 的 Flutter 产品和界面代码继续冻结。<code>app/rust/sync_host</code> 是当前 Rust 工程已有的传输层路径依赖，本规格允许只读复用，不在旧 app 目录内改它。


## 本阶段候选

源发现到三话：主验收见 [14](14-product-gaps.md)，选语言与成功空搜主动回页的目标契约见 [06](06-sources-and-translation.md#单源目录--本页查找) 和 [11](11-decisions-and-retractions.md#源发现到三话--2027-01-01-目标契约)。写手仅做共享 UI 与轻量 Node，真实三话与视觉待独立签收。上阶段常用书架的[独立复判与复盘](../../reports/sequence-independent.md#L5)、2b5b8f2方向隔离及[10](10-current-state-and-gaps.md)版本索引保留；双端原生未签、短尾和真实接管保持停线，不以结构通过宣布产品全通过。
