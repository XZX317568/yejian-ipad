# 系统架构与职责边界

## 当前运行拓扑

Android 与 iPad 当前都以原生壳拉起本机 Rust 服务，再加载仓库中的静态 Web UI。HTTP/SSE 默认监听回环地址；访问要带本次进程生成的随机会话 token。用户主动添加的漫画源和 VLM 服务是独立的外连路径。

~~~mermaid
flowchart LR
  Android["Android Activity / WebView"] -->|"JNI: start / stop"| Server["yejian-server"]
  iPad["iPad Swift / WKWebView"] -->|"C ABI: start / stop"| Server
  Web["rust-reader/web-ui<br/>共享 ES Modules"] <-->|"本机 HTTP + SSE"| Server
  Server --> Core["reader-core<br/>SQLite / 归档 / 阅读状态"]
  Server --> Sources["source-engine<br/>WASM / QuickJS / Suwayomi / OPDS"]
  Server --> Translator["translator<br/>Gemini / OpenAI 兼容"]
  Android -. "原生选择/分享/窗口能力" .-> ABridge["Android bridge"]
  iPad -. "UIDocumentPicker / Share / Haptics" .-> IBridge["Swift bridge"]
~~~

Windows 开发入口是 <code>yejian-desktop</code>（<code>yejian-server</code> crate 的 CLI），可以托管共享 Web UI。根包 <code>yejian</code> 的 <code>src/main.rs</code> 仍是 eframe 入口，不得据此描述成 Android 或 iPad 当前界面。

## Rust crate 职责

| Crate | 责任与边界 |
|---|---|
| <code>reader-core</code> / package <code>yejian-core</code> | 本地 SQLite 书库、归档导入、页流、阅读进度、归档和备份/恢复 |
| <code>source-engine</code> / package <code>yejian-sources</code> | Aidoku/WASM、QuickJS、Suwayomi、OPDS 与统一源模型 |
| <code>translator</code> / package <code>yejian-translator</code> | VLM Provider、图像预处理、坐标映射、术语表、缓存和任务调度 |
| <code>yejian-server</code> | HTTP/SSE API、静态 UI 托管、下载队列及 Android JNI / iOS C ABI 启动入口 |
| <code>platform</code> | 共用的少量移动端 Rust 桥接能力 |

优先复用现有 crate、<code>rust-reader/Cargo.lock</code> 和已有 API。新同步领域逻辑归入 Rust workspace 的独立模块/crate；配对传输可复用 <code>app/rust/sync_host</code>，但不修改被冻结的 <code>app/</code>。

## 移动端启动与所有权

- Android Activity 通过 <code>EmbeddedServer</code> 启动/停止 Rust 服务；WebView 只访问本机 origin。文件选择、分享、触感与状态栏经窄桥处理。
- iPad Swift 入口调用 Rust C ABI；<code>MainViewController</code> 建立 WKWebView，<code>NativeBridge</code> 只暴露所需系统能力。
- 同步 host 由 <code>RunningServer</code> 或等价的移动生命周期控制器单独持有；它与普通 Web UI listener 使用不同 listener/端口和鉴权方式。
- 书库、源、翻译、备份和同步业务状态归 Rust/API；Web UI 负责视图和交互；平台壳负责系统窗口和授权能力。
- 不让 JS 或 WebView 读取任意本地文件、密钥或另一个 origin 的 token。

## 模块边界与变更门禁

1. Web UI 的能力必须落在有版本的 HTTP/JSON 契约内，不能让 Android 和 iPad 各自实现一份书库或阅读状态逻辑。
2. API 字段/语义由 <code>03-rust-and-http-contracts.md</code> 管；数据结构和版本升级由 <code>07-storage-migration-and-backup.md</code> 管。
3. 设备配对与同步安全由 <code>08-lan-sync-and-security.md</code> 管。现有 <code>transfer.rs</code> 是局域网导入漫画文件的上传功能，不等于双向状态同步。
4. Linux/macOS/Xcode 实机和系统分享行为只在其实际平台上验收；Windows 浏览器矩阵不能替代原生验证。

