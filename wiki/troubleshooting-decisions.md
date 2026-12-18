# 排错与决策

> 依据：[../STATE.md](../STATE.md)、[../AGENTS.md](../AGENTS.md)、[../ARCHITECTURE.md](../ARCHITECTURE.md)、[../rust-reader/crates/reader-core/README.md](../rust-reader/crates/reader-core/README.md)、[../rust-reader/crates/source-engine/README.md](../rust-reader/crates/source-engine/README.md) 与各验收报告。

## 遇到问题先查哪里

1. 已拍板/已裁决：先看 [../STATE.md](../STATE.md) 的「v6 用户正式裁决记录」与验收记录；用户已拍板事项不再重复问。
2. 阶段范围与优先级：[../工程清单.md](../工程清单.md)；模块契约：[../ARCHITECTURE.md](../ARCHITECTURE.md)、[../rust-reader/API_CONTRACT.md](../rust-reader/API_CONTRACT.md)。
3. 历史 v4/v5 的物理书脊、纸张动画、egui 参数与裁决只作归档溯源，**不是当前路线**，不要按旧记录继续实现。

## 常见故障定位

### 构建 / 测试
- 只允许单任务：`cargo -j 1`（v6 亦用 `--offline`）；重构建前核对磁盘余量与内存；同时不要与其他重任务并行。
- 同一子任务连续失败 3 次：回滚本轮脏改动并停下向用户报告阻塞，不许假绿或跳过依赖链。
- iOS 工具链版本以 `.github/workflows/` 的 `RUSTUP_TOOLCHAIN`（1.97.0）为准。

### 书库 / 数据恢复
- 导入先写临时 `.part` 再原子改名；坏文件按文件隔离，不污染其他书；`remove_from_library` 只标记隐藏，不删档案副本，也不删用户原文件。
- 书的 ID 是内容 SHA-256；重复导入不新建、不丢进度；章节关联 `(source_id, manga_id, chapter_id)` 唯一，冲突直接报错，不静默覆盖。
- 隐私/无痕阅读不写入进度与历史；进度回退允许。
- 升级/恢复前先提示完整备份；`restore()` 才按内容识别原生/Mangayomi 备份，`import_backup()` 只接受原生格式；缺档案逐条进入 `skipped`/`failures`，不假装全部成功。
- 不要自行删除/移动用户真实数据；数据格式破坏性改动按红线先报备/问用户。

### 漫画源 / 网络
- UI 必须区分错误语义：`WebVerificationRequired` 不显示成空结果，应引导网页验证/换源；`Network`/`Load`/`FuelExhausted`/`EngineStopped` 等不可混为一谈；HTTP 4xx/5xx 不是传输错误。
- `.aix` 安装校验大小/路径/魔数，临时目录校验通过后原子替换，失败保留旧版本；不内置/不自动安装任何第三方源。
- 单源故障隔离；全源搜索带代际守卫；中文输入用 `compositionend` 防抖（E18）。
- Cloudflare 403/429/503 识别与重试/退避、代理三层分流、自动过盾 Cookie 持久化与 FlareSolverr 兼容；不把凭据/API Key/Cookie 写入 wiki 或日志。
- 换源迁移必须先预览章节对照，保留未匹配章节历史，绝不把读了一半标成已读（E04）。

### AI 翻译 / 缓存
- 缓存键含 `work_id` 等隔离项；人工微调 `user_edited` 不被普通重译静默覆盖；旧库统一 `work_id=''` 只读并通过写时复制迁移；Token/费用统计真实累加。
- 长条漫切条坐标无损映射与 IoU 去重；条漫空白切片可省费预筛；`skip_readable_hanzi` 等开关按配置生效。
- 气泡渲染/解说/前情/术语一律用防 XSS 的文本写入（`textContent`）；翻译失败不阻塞原图浏览。
- 翻译相关验证参考 [v7.0](../reports/2026-12-11-v70-falsifier-report.md)、[v7.1](../reports/2026-12-12-v71-falsifier-report.md)、[v7.2](../reports/2026-12-12-v72-falsifier-report.md) 等报告。

### 前端 / 验收环境
- 先跑 `node --check` 全部 `rust-reader/web-ui/js` + CSS 大括号平衡；Swift 改动跑语法检查/Xcode。
- `reports/2026-12-12-v80-fullshelf-audit.md` §5 记录的环境陷阱：`yejian-desktop.exe` 写 `%TEMP%` 可能遇权限错误（用目录联接指到 D 盘）；Chrome CDP 端口必须读 `user-data-dir/DevToolsActivePort`，不要从 stdout 正则抓；`completed` 标记只走 `PUT /api/library/{id}/progress`（PATCH 会静默忽略）；清理僵尸进程用脚本（如 `tools/kill-test.ps1`），不要靠单行 shell 变量拼接。
- 改动后按「三套 iPad 视口 + 0 溢出/0 报错/0 失败请求 + 独立证伪」验收，不拿假数据或构建成功充当验收。

## 文档漂移与待补

- 根 `BUILD.md`、`rust-reader/README.md`、`rust-reader/platform/ios/README.md` 仍混有旧 `egui/wgpu`/winit 自绘/旧 IPA 流程说明；v6/v8 以 `AGENTS.md`、`ARCHITECTURE.md`、`STATE.md`、`API_CONTRACT.md`、CI 与实际脚本为准。需要旧构建细节时可查 [../BUILD.md](../BUILD.md)，但不要按旧界面路线改代码。
- 主工作区未提交/待入库：主工作区 `docs/`（`工程清单.md`、`ARCHITECTURE.md`、`STATE.md` 等副本）尚未提交；相对本基线新增 2026-12-14 奶蛙图标条目（`STATE.md` 两行、`ARCHITECTURE.md` `getAppIcon/setAppIcon` 一行）标注待入库，后续合入时再改为相对链接。
- 待补：`rust-reader/crates/translator` 与 `rust-reader/crates/yejian-server` 尚无独立 README；e2e 自动验收脚本位置随任务变化，使用前先查 `reports/` 与 `STATE.md` 当前记录。
- 待核实：iPad 模拟器真跑 `ipad-sim.yml` 与 iPad Air 5 真机安装/触控/文件选择/分享/功耗/帧率；真实书源过盾可用性（如拷贝漫画/香香腐宅）仍需实机/真实网络证据。

## 指针

- 状态与裁决：[../STATE.md](../STATE.md)、[../工程清单.md](../工程清单.md)。
- 数据层约定：[../rust-reader/crates/reader-core/README.md](../rust-reader/crates/reader-core/README.md)。
- 源层错误语义与安全：[../rust-reader/crates/source-engine/README.md](../rust-reader/crates/source-engine/README.md)。
- 验收与缺陷报告：[../reports/](../reports/)；构建/启动：[../tools/run-yejian-v6.ps1](../tools/run-yejian-v6.ps1)。
