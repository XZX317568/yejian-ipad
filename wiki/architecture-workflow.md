# 架构与工作流

> 依据：[../ARCHITECTURE.md](../ARCHITECTURE.md)、[../rust-reader/API_CONTRACT.md](../rust-reader/API_CONTRACT.md)、[../AGENTS.md](../AGENTS.md)、[../STATE.md](../STATE.md)。细节以源码与原始契约文档为准。

## 总体架构

```text
iPad WKWebView 壳（platform/ios，极薄 Swift + NativeBridge/HapticBridge）
        │ 启动 Rust 服务并加载 http://127.0.0.1:<port>/?token=...
        ▼
yejian-server（本地 HTTP + SSE，Token 鉴权，静态托管 web-ui）
        ├── reader-core（yejian-core）：SQLite 书库、导入/页流、进度、备份恢复、回收站
        ├── source-engine（yejian-sources）：Aidoku WASM/QuickJS + Suwayomi + JS 沙盒 + OPDS
        └── translator（yejian-translator）：Gemini/OpenAI 双协议、切条、术语表/角色、缓存、预译调度
Windows 调试：yejian-desktop.exe + tools/run-yejian-v6.ps1（可 --lan 供 iPad 连入）
```

- `rust-reader/web-ui/`：零构建纯 ES Modules + CSS，无 CDN/第三方框架；4 套主题；含阅读器、AI 翻译叠层、书库/追更/探索/设置等模块。
- 历史 `egui/wgpu` 自绘客户端仍在 `rust-reader/` 的旧包与旧文档中，不是 v6 当前界面；阅读旧文档时注意漂移。

## 关键契约与安全边界

- 本地服务默认监听 `127.0.0.1:0`（随机空闲端口），启动生成 256-bit Token 注入 `WKWebView`（Header/Cookie），防本机跨进程越权；`--lan` 仅显式开启。
- 原生能力经 JS↔Swift Bridge 暴露：文件选择/分享、独立过盾 WebView 回收 Cookie、常亮、状态栏、触感；Windows 调试降级为浏览器等效操作。
- 三大源生态统一 ID 命名空间与 `SourceErrorKind` 诊断分层；单源故障不影响其他源与本地书库。
- JS 扩展源沙盒基于 QuickJS：每源独立 Runtime，内存/栈/超时硬熔断，禁止本地文件系统访问。
- 书库数据：内容 SHA-256 作 ID、导入先写 `.part` 再原子改名、坏文件隔离、软删隐藏不删源文件；私密/无痕模式不写阅读进度。
- 翻译：Gemini Native + OpenAI 兼容；长条漫重叠切条与坐标无损映射；术语表/角色记忆 + 跨页语境；`translations.sqlite3` 缓存（含 work_id 等键隔离，人工微调受保护，旧库 CoW 迁移）；失败不阻塞原图浏览。
- 网络：代理三层分流（按源/域名/全局）与 Cloudflare 过盾/退避重试/Cookie 持久化；凭据与 API Key 脱敏，不写入 wiki/日志。
- 路由与 JSON 字段以 [../rust-reader/API_CONTRACT.md](../rust-reader/API_CONTRACT.md) 为唯一真值（snake_case）。

## 构建、测试与验收工作流

1. **开工先读**：`AGENTS.md` → `工程清单.md`（做什么/顺序）→ `STATE.md`（做到哪/证据）→ `ARCHITECTURE.md`（模块契约）。
2. **Rust 单测**（在 `rust-reader/`，单任务离线）：
   `cargo test --offline -j 1 -p yejian-core -p yejian-sources -p yejian-translator -p yejian-server -- --test-threads=1`
3. **桌面调试构建/启动**：
   `cargo build --offline -j 1 -p yejian-server --bin yejian-desktop`；或 [../tools/run-yejian-v6.ps1](../tools/run-yejian-v6.ps1)（自动离线构建并启动；[../启动-页间v6.cmd](../启动-页间v6.cmd)）。
4. **前端静态检查**：对 `rust-reader/web-ui/js` 全部 JS 跑 `node --check`；CSS 大括号平衡；iOS Swift 用 `swiftc -frontend -parse` 或 Xcode 构建核验。
5. **独立证伪**：写手改完由独立证伪 agent 拉起真实 `yejian-desktop.exe` + 真实 CBZ / Mock Suwayomi / JS 源 / Mock VLM，用 Chrome CDP 在 `820×1180`、`1180×820`、`375×1180` 三套 iPad 视口跑全链路并审图；要求 0 console.error、0 pageerror、0 失败 HTTP、0 横向溢出。
6. **iOS 云端构建**：推送 `work/*` 需用户授权；CI 见 [../.github/workflows/ipad-sim.yml](../.github/workflows/ipad-sim.yml) 与 [../.github/workflows/ipad.yml](../.github/workflows/ipad.yml)（工具链以 `RUSTUP_TOOLCHAIN` 为准，当前 1.97.0）。构建脚本：[../tools/build-rust-ios.sh](../tools/build-rust-ios.sh)。
7. **每轮收尾**：贴 `git status --porcelain`、`git log --oneline -1`、测试/构建退出码、独立证伪报告摘要与路径；连续失败 3 次回滚并停下汇报。

## 入口指针

- 架构蓝图：[../ARCHITECTURE.md](../ARCHITECTURE.md)；接口契约：[../rust-reader/API_CONTRACT.md](../rust-reader/API_CONTRACT.md)。
- Crate 说明：[reader-core](../rust-reader/crates/reader-core/README.md)、[source-engine](../rust-reader/crates/source-engine/README.md)；`translator` 与 `yejian-server` 暂无独立 README，待补（先读源码与 `ARCHITECTURE.md`）。
- 构建/启动脚本：[run-yejian-v6.ps1](../tools/run-yejian-v6.ps1)、[build-rust-ios.sh](../tools/build-rust-ios.sh)、[capture-ipad-simulator.sh](../tools/capture-ipad-simulator.sh)。
- 验收报告与缺陷证据：[../reports/](../reports/)；长状态记录：[../STATE.md](../STATE.md)。
- 待补：根 [../BUILD.md](../BUILD.md)、[../rust-reader/README.md](../rust-reader/README.md)、[../rust-reader/platform/ios/README.md](../rust-reader/platform/ios/README.md) 仍混有旧 egui/winit 时代内容，v6 构建/外壳以 `ARCHITECTURE.md`、`STATE.md`、CI 与脚本为准。
