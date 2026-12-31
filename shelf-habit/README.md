# 常用书架候选 · 独立证伪输入

本轮实现及针对性证据已备齐，**最终验收等待用户另派独立证伪**。看板已换成本阶段主验收，六项竞品等级未改，未执行最终 `--review`。

## 从这里验收，不从旧 HEAD 启动

- 完整候选根：`D:/Documents/aidoku-worktrees/kettu-session-341844-b22cd86a/shelf-habit/candidate`。
- 真实产品只读基线：`D:/Documents/aidoku-next`，`work/yejian-cross-reader`，HEAD `8bd633f` 加原有 **110 M、401 ??**；收尾状态与开工记录一致。
- 本轮增量：[`changes.patch`](changes.patch)，14 个文件。不是相对裸 HEAD 的 Folio 全量差异。
- 白名单：[`evidence/copy-manifest.json`](evidence/copy-manifest.json)，208 个必要公开源码/规格/测试文件。未复制库数据、凭证、缓存、仓库元数据、归档或历史产物。
- 后端只读输入：`D:/Documents/aidoku-next/rust-reader/target/debug/yejian-desktop.exe`。候选 UI 位于 `candidate/rust-reader/web-ui`；未改 Rust、库结构、同步或备份，也未打包、安装、推送或发布。

## 读者现在如何使用

在原有书架筛选中选择「在读＋只看离线」，点 **记作常用**。重开只恢复这两个条件，从最新书架重新筛书，不恢复关键词或结果列表。

- **暂看全部**：一步清掉本次条件与查询，常用仍留给下次；也可「使用常用」回去。
- **更新常用**：保存这次明确选择的新组合。
- **不再记住**：永久取消设备常用，本次筛选保留；下次默认全部。成功与失败分别反馈。
- 无痕中不恢复、不保存、不取消；未保存者仍默认全部。零命中仍有查看全部与取消出口。

只保存 `{filter: all|reading|unread|done, offline: boolean}`。Android 使用专用窄桥与私有偏好，`commit()` 后回执；iPad 使用当前主框架/回环 origin 校验、UserDefaults 落盘确认与读回。设备键不含回环端口。不支持此能力的浏览器/旧壳只用当前同源存储，界面注明换地址不恢复；支持桥的壳失败不降级冒充成功。

读写有选择版本保护，写请求串行；新选择优先。重渲染后的当前控件接收迟到结果。回执超时只报“未获确认”，不推断设备一定写了或没写。

## 同一混合书架的前后证据

真实 Rust + Chrome，390×844，合成 QuickJS 来源与归档。三部作品：已下载且在读《海灯纪事》、未下载且在读《海上来信》、未读本地卷《海岸漫游》；第一部两个章节共用归档。每次冷启都关闭本单浏览器上下文和后端，启动新进程并核对端口改变。

| 路径 | 改前 | 候选 | 原始证据 |
|---|---|---|---|
| 同一库存冷启，找在读＋离线 | 默认三部，需重选两次 | 零次重筛操作，直接只有《海灯纪事》 | `android-delivery.log:5,10`；`ipad-delivery.log:5,10` |
| 读第 2 页→第 3 页→回架 | 原基线已有本次条件保留 | 保留条件、查询和正确章节；再次冷启续读第 3 页 | `android-delivery.log:8` 及脚本正文页断言 |
| 新本地卷在 Rust 中变为在读，再冷启 | 不作为同库存比较 | 新卷进入组合，非缓存名单；状态计数由 1 在读变为 2 | `android-delivery.log:12` |
| 暂看全部／详情返回 | — | 一次看三部、常用不变；详情返回保留组合 | `android-delivery.log:13–14` |
| 保存零命中组合后冷启 | — | 空结果可一步看全部；取消后冷启默认全部 | `android-delivery.log:16,18` |
| 存储拒绝／迟到回执 | — | 不报保存或取消成功；重渲染后反馈与重筛正常 | `fault-complete.log:4–7` |
| 浏览器范围 | — | 同源重载恢复，后端换端口不恢复 | `browser-delivery.log` |

上表日志均在 [`evidence/`](evidence/)。操作数只衡量找书负担，不推断等待时间，也不宣称胜过竞品同机体验。

### 视觉证据与边界

- 最终 Android 桥模拟截图目录见 `android-delivery.log:1`：`02-before-cold.png`、`05a-same-shelf-cold.png`、`05-candidate-cold.png`、`06-temporary-all.png`、`07-empty-cold.png`、`08-narrow-apple.png`、`08-narrow-google.png`。
- iPad 桥模拟截图：`evidence/ipad-0R6hdK/`，含同条件冷启与空态。
- 320×700、200% 字号，两种 UI 系统均横向溢出 0，启用按钮至少 44×44；允许滚动，不把整架硬塞首屏。使用原语义令牌，无新增大面板。
- 已在 Kettu 内置浏览器实际点选、记住并观察 390×844 画面；它使用浏览器同源存储，不是移动桥。另看了实际生成的大字截图。这些是实现者观察，不是独立审图结论。

## 可复跑命令与环境

在本单工作树根执行。Node `v24.16.0`、Windows PowerShell、已有 Chrome 和 playwright-core；不下载依赖。每个脚本创建 `shelf-habit/runtime/` 内的合成数据和浏览器档案，只关闭自己启动的短时进程。日志不输出测试访问令牌。

```powershell
$env:FOLIO_PLAYWRIGHT = (Get-ChildItem "$env:LOCALAPPDATA/ms-playwright/.links" -File |
  ForEach-Object { Get-Content $_.FullName } | Select-Object -First 1)
$env:FOLIO_BROWSER = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:FOLIO_BINARY = 'D:/Documents/aidoku-next/rust-reader/target/debug/yejian-desktop.exe'
node shelf-habit/accept.mjs android
node shelf-habit/accept.mjs ipad
node shelf-habit/accept.mjs browser
node shelf-habit/accept.mjs android --fault-only
```

`android/ipad` 是**宿主文件支撑的窄桥模拟**；关闭真实浏览器与 Rust 进程、换端口，但没有运行 Android SharedPreferences 或 WKWebView。`browser` 专门验证同源范围。`--fault-only` 验存储拒绝、迟到保存/初读与重渲染；单测另验无痕、非法值、并发选择和超时。

```powershell
node --test shelf-habit/candidate/rust-reader/web-ui/tests/shelf-habit*.test.mjs `
  shelf-habit/candidate/rust-reader/web-ui/tests/folio-home*.test.mjs `
  shelf-habit/candidate/rust-reader/web-ui/tests/folio-downloaded.test.mjs `
  shelf-habit/candidate/rust-reader/web-ui/tests/folio-review-local.test.mjs `
  shelf-habit/candidate/rust-reader/web-ui/tests/migration-home.test.mjs `
  shelf-habit/candidate/rust-reader/web-ui/tests/ui-system.test.mjs `
  shelf-habit/candidate/rust-reader/web-ui/tests/update-reading.test.mjs
node shelf-habit/compile-android.mjs
swiftc -frontend -parse shelf-habit/candidate/rust-reader/platform/ios/Yejian/NativeBridge.swift
node shelf-habit/check-candidate.mjs
git -C D:/Documents/aidoku-next apply --check "$PWD/shelf-habit/changes.patch"
```

最后一条仅检查，**不要向基线 apply**。`check-candidate.mjs` 使用原门禁，候选 14 的历史链接仍按只读产品根解析；未复制历史报告来凑路径。完整候选目录缺少那些历史报告，因此不要把裸运行候选根的门禁误当成同一种核验。最终 `--review` 要等独立证伪。

若另一隔离目录需要重建，将 `prepare.mjs` 和 `changes.patch` 放入一个新的 `shelf-habit/`，创建其 `evidence/` 后运行 `node shelf-habit/prepare.mjs D:/Documents/aidoku-next --apply`。仅取白名单，拒绝覆盖已有 base/candidate。已实跑重建并逐文件匹配 14 个增量文件：`evidence/patch-replay.log`。真实基线将来变动导致补丁检查失败时，停止并重新核对，不强行应用。

## 已跑检查与剩余验收

| 检查 | 结果 | 日志 |
|---|---|---|
| 针对性单测及必要回归 | 72/72，退出 0，约 0.42 s | `unit-delivery.log` |
| 共享 UI JS 语法 | 135 文件，退出 0 | `syntax.log` |
| Android 实际桥源码＋调用者桩＋已装 android.jar 编译 | 退出 0；不是 APK 或生命周期验收 | `android-compile.log` |
| Swift 语法解析 | 退出 0；未做 UIKit 类型检查/链接 | `swift-parse.log` |
| Android 桥模拟完整对照 | 退出 0，约 14.5 s | `android-delivery.log` |
| iPad 桥模拟完整对照 | 退出 0，约 15.2 s | `ipad-delivery.log` |
| 浏览器同源范围 | 退出 0，约 8.6 s | `browser-delivery.log` |
| 失败反馈与迟到结果 | 退出 0，约 7.9 s | `fault-complete.log` |
| 开工原产品门禁／候选阶段核验／补丁检查与回放 | 均退出 0 | `baseline-product-check.log`、`candidate-gate.log`、`patch-check-baseline.log`、`patch-replay.log` |

没有 Rust 改动，复用同一个现有后端，不重跑下载恢复、不做 Cargo 或原生打包。未取得真实 Android/iPad 生命周期、系统存储失败、Swift 类型检查及独立证伪；由用户指定证伪者继续，真机/安装仍需用户授权。本轮不据此收尾看板或标领先。

早期一次单测因复用带初始化标记的测试视图失败，已修正夹具；一次验收脚本试点已禁用的“已是常用”失败，已改成正确条件。补丁初版漏新文件，被完整回放识别后修正；最终回放包含全部 14 文件。以上不混进成功证据。

## 竞品功能参照与原阶段证据

Aidoku 0.8 官方记录确认 persistent filters；Mihon 固定 `v0.21.3` 的 `domain/src/main/java/tachiyomi/domain/library/service/LibraryPreferences.kt:76,81,83,93` 分别定义下载、未读、已开始和完成筛选偏好。公开出处与定位见 `evidence/official-reference.json`。只作功能参照，未做竞品同机测试。

候选规格的 `00/14` 已更新主验收，`11` 增补设备本地契约。`10:153–157` 及原产品 `reports/mooring-*`、`reports/shelf-lens-comparison.md` 原样保留在只读基线，不搬历史产物；独立证伪后再补阶段复盘、更新看板及运行 `--review`。
