# 当前源码现状与差距

本页按候选保留事实和失败；当前选题、六项对照和待办统一见[竞品差距看板](14-product-gaps.md)。下文早期基线不代表当前安装版。

## 本分支基线

- 新分支从 <code>work/sumi-1.6-android-polish</code> 的 <code>8bd633f</code> 建立：<code>work/yejian-dual-client-reframe</code>。
- Android gradle 当前标 1.5.0 / code 21；iPad Xcode 工程标 0.6.0 / build 8。
- Android Activity 和 iPad MainViewController 当前都运行 WebView；其共享资源来自 <code>rust-reader/web-ui</code>。iPad README 中的 eframe/wgpu 说明与实际源码矛盾。
- Rust workspace 有 reader-core、source-engine、translator、yejian-server 四个主要 crate；Flutter <code>app/</code> 仍是分离的旧应用与独立数据容器。
- <code>reader-core</code> SQLite schema 为 user_version 4。

## 已有能力与差距

| 项 | 当前证据 | 新目标状态 |
|---|---|---|
| 两个移动壳 | Android <code>RustActivity</code> + iPad <code>MainViewController</code> 都托管本机服务上的共享 Web UI | 保留共同业务能力，分别修复平台体验 |
| LAN 导入漫画 | <code>routes/transfer.rs</code> 生成带 session token 的单向上传页并调用 library import | 保留；禁止标成双端自动同步 |
| Rust 同步 transport | <code>app/rust/sync_host</code> 有 mutual-TLS host/client、pairing window、fingerprint revoke 和测试 | 只读复用底层 transport |
| 旧 Rust ProgressSync | <code>rust-reader/src/sync.rs</code> 是 eframe 路线；packet 是 ProgressRecord。该实现把 identity JSON 写入 data root | 不算移动 Web UI 的集成，也不复用其 key 存储方式 |
| Flutter SyncEngine | <code>app/docs/sync.md</code> 记录账户/server 与 host-client 两种传输；按更新时间 newest-wins | 旧协议历史参考；双端新协议按本规格显式留冲突 |
| native 页间备份 | reader-core 支持 manifest v1 ZIP 与逐本结果 | 继续兼容 |
| 旧 <code>app/</code> 备份 | app 原生 export 是版本 2 ZIP，内有 JSON <code>*.backup.db</code>，并可加密 | 当前 Rust importer 未支持密码 ZIP；新分支目标需补上并报告媒体缺失 |
| 旧 v6 视觉报告 | v8.0 的 34/34 报告来自 <code>work/v6-books-reader</code>，2026-12-12 | 只作历史，不代表新分支 Sumi 1.5.0 checkout |

## 过时入口

- <code>docs/工程清单.md</code>、<code>docs/STATE.md</code>、<code>docs/ARCHITECTURE.md</code>仍描述 iPad 主线和旧 v6 分支。
- <code>docs/IMPLEMENTATION.md</code>开头写旧 egui/wgpu 书架当前目标；<code>rust-reader/README.md</code>沿用相同旧描述。
- <code>rust-reader/platform/ios/README.md</code>仍称 iOS 用 winit/Metal 绘制，但当前实现是 WKWebView。
- <code>reports/2026-12-13-sumi-1.2.1-qa.md</code>明确本轮使用模拟数据，只审了最终包里的 UI 页面；不能当当前 1.5.0 真实服务/原生壳全链路证据。

## 当前分支验收证据

规格阶段已完成 Rust workspace 测试、Web UI JavaScript 语法门和规格本地链接检查。尚未完成 Kettu 浏览器、真实 yejian-server + Chrome 全流程、Android 原生或 iPad simulator 基线。现有证据写入 <code>reports/dual-client-reframe-baseline.md</code>；新实现开始后追加对应 verifier 报告，不把未执行项写成 PASS。



## work/yejian-cross-reader · 2026-12-29 增量
- 预览单独使用 Android app.yejian.reader.mobile.folio，1.8.0-folio / 24。正式包身份与版本未切换。移动端仍共享 Web UI 与 Rust 服务。
- 迁入书架已接入 Aidoku 二进制 .aib / 旧 JSON、Mihon / Komikku gzip protobuf、VeneraNext。备份内同名作品不等于同一漫画；源 ID、章节键和版本均参与核对。没有真实媒体的记录需要重新接入来源。原生 ZIP 可选携带在线阅读记录，和外部迁入书架不是同一个容器。
- 独立反例、修复与验证入口见 reports/folio-handoff.md。真实后端 + Chrome 的桌面联调含真实 WebAssembly 解析、QuickJS、合成协议、备份和还原；尚缺原客户端真实备份、双端原生运行、全生态适配率和同机对照。旧应用的加密备份和自动双端同步仍是差距。

- Android API 37 系列 x86_64 模拟器已安装 .folio 隔离验证包，实跑中英文公开来源、翻页、收藏和续读。截图与页面树见 reports/android-folio18；独立复验结论见 reports/origin-independent.md 第 105 行起。

### 1.9.0-folio / 25 · 离线续读与追更

- Android ARM64 调试预览见 reports/Yejian-1.9.0-folio.apk，使用路径与日志索引见 reports/offgrid-handoff.md。x86_64 模拟器覆盖安装与实读见 reports/android-folio19/，20–21 为最后一次后端修复后的候选。无 iPad 原生结论。
- 同一原卷的多话关联独立于下载日志。书架、本地复用的在线入口与进度提交核对卷和章节；不可用副本可重新检查。单本重试按原身份，异常目录不参与已知总数和未读数更新。首次独立反例及其闭环详见 reports/offgrid-independent.md:59 起。
- 四类来源的合成搜索、追更、下载后离线逐页读取见 reports/offgrid-counted-sources.log；合成备份迁入见 reports/offgrid-counted-origin.log。未解决真实扩展覆盖率、自动双端同步、iPad 原生验收与同机竞品对照。

### 1.10.0-folio / 26 · 来源兼容与筛选

- Android ARM64 预览包 reports/Yejian-1.10.0-folio.apk。Aidoku 按源声明提交内部选项值与差量；Suwayomi 修正 GraphQL 章节字段、嵌套筛选、旧协议 quick-search、标准页表身份以及扩展写请求重复发送。单源浏览不再等待慢筛选。
- reports/relay-independent.md:131 起为最终独立复验结论，保留两轮发现的反例；reports/relay-handoff.md 记录环境、用法与范围。真实 Rust + Chrome 使用合成来源；Android x86_64 模拟器更新后保留离线下载与页码。真实 Suwayomi 部署、第三方扩展覆盖率、iPad 原生、自动双端同步及竞品对照仍待验证或实现。

### 1.11.1-folio / 28 · 页图上下文、预读和小数话号

- Android ARM64 预览包 reports/Yejian-1.11.1-folio.apk，安装、范围与完整命令见 reports/prism-handoff.md。实际安装 webアクション v2 的 x86_64 模拟器从 27 更新到 28 后保留两话离线下载、来源和页码，目录小数话号已修正；需确认画面时点击后恢复第 2/28 页，随后右翻至第 3 页。见 reports/android-folio21/10-final-detail、11-confirm、12-final-resume、13-final-turn。
- reports/prism-independent.md:14、39、57、70 起分别记录同址异图、断图重试、小数话号和相邻预读独立验证。桌面真实 Rust + Chrome 运行合成 .aix，确认像素、翻译输入、断网后归档顺序和失败不记已读。真实四源中两日文源前两页能显示；WEBTOON、Naver 的首图服务器超时，见 reports/prism-publishers.log、prism-publishers-ja.log。真实 Suwayomi、iPad 原生运行、双端自动同步、完整兼容率与竞品同机基准仍是缺口。

### 1.12.0-folio / 29 · Suwayomi 书架与双进度续读

- Android ARM64 预览包 reports/Yejian-1.12.0-folio.apk。安装、构建与验收记录：reports/channel-handoff.md。发现页新增 Suwayomi 服务器书架、分页和搜索。服务器位置与本机位置分开，确认页面后才在本机接续，不自动复制收藏或写回阅读状态。此路径通过 Suwayomi，不在设备直接运行扩展 APK。
- 官方 Suwayomi-Server v2.4.2373、内置 Local source 和自制漫画已实测。Android x86_64 模拟器由 28 升至 29，保留两话已有下载；服务器第 2 页接续后回翻，本机第 1 页与远端第 2 页并存。上游退出后首次冷启动从本机第 1 页离线读，翻页后再冷启动从封面回到第 2 页。见 reports/android-folio24/08-positions.txt:32–34、upstream.txt:4–7、closed.txt、11-offline.txt:39–40、13-offline-controls.txt:42–47、15-offline-resume.txt:39–40。
- 双实例隔离与停用重试独立复验见 reports/channel-independent.md:68–74、95–100，桌面联调与归档原图一致性见 reports/channel-guard-flow.log:4–13。不同服务器不得复用已绑定的身份；同址换库需新建连接。真实第三方扩展矩阵、ARM64 和 iPad 真机、双端自动同步与同机竞品对照仍未完成。

### 2026-12-30 · Tide 原卷接力（开发树，不在 1.12 安装包）

- yejian-server 新增独立 mTLS 邀请、双向核对、主机批准和前台进度交换。只对双方指定且可用的独立本地卷生效。书架展示两端缩略图、页内位置、另选页、稍后与断线状态，冲突不自动选较新或更远的一侧。服务端链路、实验入口和限制见 reports/tide-handoff.md。
- 真实回环双实例 + 两个临时身份 + Chrome：批准前拒绝、分歧处理、过期决定 409、同页 12.5% 与 81.25%、关闭主机后本地读到第 5 页并刷新，见 reports/tide-final-flow.log:2–10。原生持久化、配对界面、两台移动设备互连、角色切换、多实体和媒体传输未验收；现有 APK 的 Suwayomi 书架不会开启此功能。
- 最终候选：首次开书延迟写入、无痕切换残留、重开偏移取整三个反例已修复。独立复验及范围见 reports/tide-independent.md:59，最新后端和 UI 运行结果见 reports/tide-touch-flow.log。

### 1.13.0-folio / 30 · Aidoku 归档内页

- 预览包 reports/Yejian-1.13.0-folio.apk，构建与范围见 reports/parcel-handoff.md。Aidoku ZipFile 按包内完整路径取图，同页表内并发共用，淘汰后拒绝跨版本拼卷。合成 WASM + 真实服务和 Chrome 的独立复验见 reports/parcel-independent.md:34。未做本版原生实机验收，双端配对壳仍未启用。

### 1.14.0-folio / 31 · 按译组连读

- reports/Yejian-1.14.0-folio.apk。按来源和作品指定译组，详情、后续未读下载和连读使用同一范围，追更保留全目录。独立复验见 reports/voices-independent.md:32，修复了在途旧目录污染新组离线键。
- 合成 Suwayomi 目录与真实 Android 模拟器实读见 reports/voices-handoff.md、reports/voices-device/15-reopen.jpg。未在 ARM64 手机、WKWebView 或全部第三方扩展验收。

### 1.15.0-folio / 32 · 按译组追更

- reports/Yejian-1.15.0-folio.apk。追更页面按连读译组投影最新话、时间和未读数，保留全量目录。切回原组不会继承其他组的更新时间，缺组时可直接换组。见 reports/beacon-independent.md:37 和 reports/beacon-final-flow.log:4–14。
- 1.14 预览版升级和两次更新在 x86_64 Android 模拟器上实测，跨日重启见 reports/beacon-device/02-restart.jpg。构建与验收范围见 reports/beacon-handoff.md；ARM64 包结构已核对，实体手机和 iPad WKWebView 未验。

### 1.16.0-folio / 33 · 取图超时与单页恢复

- 安卓 ARM64 调试预览包 [Yejian-1.16.0-folio.apk](../../reports/Yejian-1.16.0-folio.apk)。能识别超时阶段时，阅读器提供“重试本页”和“网络与偏好”。未解码不记进度；旋转或查看偏好不重发请求。独立复核发现并复验了旋转重复请求和预设文字挤压，见 [ripple-independent.md:47](../../reports/ripple-independent.md#L47)。
- Android x86_64 模拟器从 1.15 升级后保留原下载与追更。用自制 Aidoku 来源《夜航》复现超时，手动恢复第 1 页后，关闭测试源仍能翻到已预读的第 2 页。构建、界面和命令见 [ripple-handoff.md](../../reports/ripple-handoff.md)。ARM64 手机与 iPad WKWebView 未实测。
- [四源实站检查](../../reports/ripple-live-four.log#L2) 通过 2/4，退出 1。WEBTOON 和 Naver 能列出章节，但本环境下默认直连首图约 20 秒后连接超时。系统客户端经已有代理能解码相同图片，见 [对照记录](../../reports/ripple-control-decode.log#L11)。本版未改默认线路。
- [另测两话至末页](../../reports/ripple-live-chapters.log#L3)：真实扩展经页间服务和桌面 Chrome 解码，ja.comicaction v2 为 28/28 页，ja.comicdays v3 为 62/62 页，退出 0。该结果限于抽测的两话。

### 1.17.0-folio / 34 · 断页找版本

- [安卓 ARM64 调试预览](../../reports/Yejian-1.17.0-folio.apk)和[操作及复现记录](../../reports/harbor-handoff.md)。未绑定备选的在线作品可在断页或工具栏主动找其他版本。先选搜索范围，再核对章节与候选页；未选项不加入自动换源。已关联切换、迁入、无痕与离线仍各走原有路径。
- [真实服务 + Chrome](../../reports/harbor-fit.log#L3)：合成 Aidoku 首图超时，新 JS 版多一张封面，实读确认的是新第 2/3 页。取消时无新关联，确认后原图仍仅请求一次。[独立复核](../../reports/harbor-independent.md#L42)记录同名来源、旧提示及[大字溢出](../../reports/harbor-independent.md#L55)的修复。
- Android 17 x86_64 模拟器从 1.16 升级，在两套独立本地 Aidoku 测试来源间实际换源并[读到章末](../../reports/harbor-device/08-last.jpg)。本版未调整代理或重测真实站点；1.16 的 WEBTOON、Naver 直连问题仍待解决。跨生态实站、ARM64 实体手机、iPad WKWebView 和同机竞品对照未验。

### 1.18.0-folio / 35 · 离线备读

- [Android ARM64 调试预览](../../reports/Yejian-1.18.0-folio.apk)与[使用及复现](../../reports/passage-handoff.md)。在线阅读器的「更多 → 离线备读」按当前连读顺序选择本话起至多 12 话，复用可读下载，失败与暂停分别处理。核对本机页表后可原位切离线。
- 合成 Suwayomi 双译组：真实 Rust 服务与 Chrome [一次提交三话、断源后读完六页](../../reports/passage-faults.log#L4)，原目录保留六条。独立检查了同号同名下载、在途任务、重复画面和取消。误报跳章的提示已[复验闭环](../../reports/passage-independent.md#L48)。
- Android 17 x86_64 模拟器从 1.17 升级，只选白帆组。上游退出后切离线读到[第 3 话](../../reports/passage-device/09-third.jpg)及[最后一页](../../reports/passage-device/10-end.jpg)。模拟器只测了三话；12 话上限有单测。ARM64 手机、iPad WKWebView、真实第三方扩展矩阵及同机竞品对照仍待验。

### 1.19.0-folio / 36 · 来源偏好隔离和整话实读

- [Android ARM64 调试预览](../../reports/Yejian-1.19.0-folio.apk) · [兼容矩阵、命令和阻塞条件](../../reports/confluence-handoff.md)。同名 defaults 改由统一来源中心的各 WASM 实例分别持有。旧版同一对相反开关都读成开启；[相同输入复验](../../reports/confluence-core.log#L12)已分开。独立复核覆盖跨库、冷启动、旧提交和[大字回归](../../reports/confluence-independent.md#L49)。
- 本版桌面 Rust + Chrome 使用真实 Aidoku 少年 Jump+ v3：[同一作品切换锁定话显示](../../reports/confluence-real.log#L2)，23 话变为 8 话。[搜索、详情、83 页在线解码、83 页下载、停用来源冷读及再次重启续读](../../reports/confluence-chapter.log#L3)退出 0。网页筛选项 0 个，未把目录开关计为筛选。Android x86_64 单独使用自制扩展核验升级和偏好持久化。
- MANGA Plus v6 仍失败：[浏览 502](../../reports/confluence-real.log#L7)；独立引擎三入口[HTTP 200、各 4 字节，随后来源消息失败](../../reports/confluence-catalog.log#L11)。已停止重复外访，等同版参考客户端或公开协议样本区分响应与宿主解析。WEBTOON/Naver 继续保留 1.16 阻塞。Mihon 仍通过 Suwayomi；真实第三方扩展、ARM64 手机、iPad 原生和同条件竞品对照未验。

### 2026-12-31 · Crosscurrent（开发树，实站停线，未发包）

- 单源目录按当前页书名或作者找书，保留原索引、筛选与页码；Suwayomi 失败可主动查同服收藏。独立发现详情错配，修复后[204 → 777 在详情被拦下，重试原键恢复](../../reports/crosscurrent-independent.md#L45)。[Web 测试](../../reports/crosscurrent-web.log)与[两种协议专项](../../reports/crosscurrent-identity-fix.log)退出 0。
- [真实扩展版本、矩阵与停线条件](../../reports/crosscurrent-handoff.md)：Pepper&Carrot 1.6.2 经 Suwayomi v2.4.2373，APK 转换路径筛选失败；签名 JVM JAR 在预热后中文筛选 13 → 15 部，页内找到 2 部，原键详情与目录 39 话。扩展原生文字搜索不支持，冷目录超时仍在。此前另一次实站 6 页解码、下载及断服冷读，分段复验恢复第 2 页；本候选同程第三次[卡在页表 502](../../reports/crosscurrent-find-settled.log#L36)，停止重试。来源适配器待隔离同话页表对照；本次未构建或安装新版，1.19 仍为上一安装版。双端真机与同机竞品对照未验。

### 2026-12-31 · Crosscurrent 隔离对照（仍未发包）

- [实站分项记录](../../reports/crosscurrent-handoff.md#L5)：无封面干扰时，英文第 1 话的页间页表与同一 Suwayomi 对照均为 6 页、路径同序。等封面请求结束后英文第 3 页仍曾返回 502，单独取该图可解码但用了 19,526 ms。服务器随后读取可能命中缓存。
- [中文主作品](../../reports/crosscurrent-cn.log#L30)按源站 cn 标识与伴随作品分开，确认命中、39 话、首话页表 6 页。原候选在第 4 页 20,019 ms 返回 502；当次未完成下载与断服复验。

### 2026-12-31 · Crosscurrent 同服正文图等待

- 经用户确认，仅将 Suwayomi 同源、同部署前缀的标准章节图片单次请求上限从 20 秒调整到 45 秒。封面、目录、页表和外站图片仍用原有上限。[作用域单测与两种协议测试](../../reports/crosscurrent-window-core.log) 10 项通过。
- 第一版调整的桌面实站结果见[过渡候选](../../reports/crosscurrent-window-cn.log#L30)。独立复核发现同址封面和跨端口跳转也得到了长等待，已在下列交付版中修复。

### 1.20.0-folio / 37 · 单源本页查找与慢图续读

- [Android ARM64 调试预览](../../reports/Yejian-1.20.0-folio.apk) · [验收记录、命令和限制](../../reports/crosscurrent-handoff.md)。Suwayomi 仅同部署标准正文图单次上限 45 秒；同址封面、跨端口跳转保持 20 秒。等待提示、超时不写进度、手动重试、作品错配保护均经独立复验。见[等待范围](../../reports/crosscurrent-window-independent.md#L45)和[详情身份](../../reports/crosscurrent-independent.md#L45)。
- Suwayomi v2.4.2373，签名 JVM JAR Pepper&Carrot 1.6.2，桌面真实 Rust + Chrome：[中文第 4 页 24,135 ms 解码成功](../../reports/crosscurrent-scoped-cn.log#L44)，[英文第 3 页 9,231 ms](../../reports/crosscurrent-scoped-en.log#L41)。两个版本第 1 话各 6/6 页在线、下载、断服重启后按序解码并核对画面抽样，第二次重启均续读第 2 页。目录已预热，封面仍有失败。原生文字检索、冷目录、APK 转换、MANGA Plus 及 WEBTOON/Naver 问题未解决。
- Android x86_64 模拟器从 1.19 升级，保留测试书库并[核对本页查找与退出](../../reports/crosscurrent-device/07-back.txt)，未在模拟器实读该外站。ARM64 实体机、iPad 原生、更多第三方扩展和同机竞品对照仍待验。

### 2026-12-31 · 共享书架组合筛选（开发树，不在 1.20 包内）

- [同条件改前改后、截图与命令](../../reports/shelf-lens-comparison.md)。真实桌面 Rust + Chrome，合成 QuickJS 来源和导入归档。在三本同字书中，「在读＋只看离线」从夹入未读本地卷变为只命中目标；从第 2 页翻至第 3 页，退出仍保留原检索和两个筛选，再次打开到第 3 页。断源后上游访问为 0。换主标签或重载会清空条件。
- 书架筛选不等同全局断网，也不改变迁入书架、旧入口或 Suwayomi 部署约定。Android / iPad 原生体验和两款竞品同机对照仍待验。[六项差距与复盘](14-product-gaps.md)决定下一优先项。
- [独立证伪与审图](../../reports/shelf-lens-independent.md#L27)：同名异话不误续，私密作品和关联下载不计入，详情标已读后重算。200% 字号需滚动，临时筛选不及跨次保存；[产品门禁复验](../../reports/shelf-lens-independent.md#L55)拒绝九个错误变体。下一项对照普通追更到未读正文的路径。

### 2026-12-31 · 共享追更直读（开发树，不在 1.20 包内）

- [同条件对照](../../reports/next-read-comparison.md)：桌面真实 Rust + Chrome，回环 Suwayomi 双译组合成目录。所选组最新第 3 话，另一组有更新的进度。追更到本组第 2 话第 2 页从[两次点击](../../reports/next-read-before.log#L7)减至[一次](../../reports/next-read-complete.log#L6)。读完退出时卡片、页头、追更标签、导航与服务端同为 1；目录仍可换组，主动标未读从第 1 页打开。
- 完整检查发布第 4 话后，未重进目录，从阅读器下载 3 页。关闭上游重启后，从追更[本地读取第 2、3 页并追平](../../reports/next-read-complete.log#L28)，期间浏览器没有请求来源目录、详情和页表。保留原始 7 个键及另一译组原进度。仅验证合成样本，实际扩展、两端原生和同机竞品仍待验。
- [独立实读](../../reports/next-read-independent.md#L25)另验两话同时发布、只下了后话、仅补下载前话及私密旧入口。断供冷读需额外确认一次画面。初次复核发现确认期间切组可误写最近话；修订后[在线、本地各一组换组与不换组对照](../../reports/next-read-independent.md#L50)均退出 0。切组后拒绝旧正文，不打开另一组、不写进度；未切组可正常续读。

### 2026-12-31 · 两套真实扩展下的连续阅读和精准备读（开发树，不在 1.20 包内）

- [Comic Action 同书对照与实拍](../../reports/tandem-comparison.md)：桌面 Rust + Chrome，Aidoku ja.comicaction v2 与 Mihon ja.comicaction 1.6.3（106003，签名 JAR、隔离 Suwayomi v2.4.2373）均从空库得到 246 部，全名命中同书。后者从界面切换筛选后 30 部，重置 246 部，前者无筛选控件。目录分别为倒序 3.1/2.2/2.1/1 和正序 1/2/2/3。第 1 话均在线解码 28/28 页，章末进入第 2 话①。
- [旧备读](../../reports/tandem-before.log#L19)无法只选两段，新版从阅读器只提交①②两个原始键，分别保存 12、16 页。Mihon [停服冷读](../../reports/tandem-mihon-read.log#L30)与 Aidoku [停源同库续读](../../reports/tandem-aix-resume.log#L3)均从①第 2 页读到②末页，保留四条目录、三条已读，一条未读。仅限同站样本，双端原生和竞品同机对照未验。
- [Aidoku 原始取样断言失败](../../reports/tandem-aix-read.log#L23)，后续[相同设置的原图和下载抽样对照](../../reports/tandem-picture-scoped.log#L6)一致；新实例未先读目录时[直取页表 502](../../reports/tandem-same-page.log#L6)独立保留，不能据此推断用户的已下载章节不可读。
- [独立证伪](../../reports/tandem-independent.md#L9)暴露长目录下拉框撑破面板和大字不生效。约束网格宽度，选中标题换行，底部按钮跟随字号。[原探针及独立复核](../../reports/tandem-recheck.md#L5)两项关闭。长目录 12 个终点与改选取消、只补缺话均用夹具验证，不能外推为实站批量下载 12 话。

### 2026-12-31 · 下载中断后接续与断源续读（开发树，不在 1.20 包内）

- [实站对照](../../reports/mooring-comparison.md#L11)：Comic Action 同书，Aidoku ja.comicaction v2 旧版在 1/12 页时中断，重开原话和排队项均报缺 URL。恢复逻辑按原作品重新取得唯一章节键；该扩展和 Mihon ja.comicaction 1.6.3（106003，经 Suwayomi v2.4.2373）分别接续至 12/12、16/16，另一条手动暂停项仍暂停。停用测试来源或停止隔离测试服务器后，重开书架能从上篇第 2 页继续读到下篇末页。仅同站、桌面 Rust + Chrome，不计双端或竞品实测。
- [可计数的协议夹具](../../reports/mooring-flow.log#L7)重取损坏、地址变化和缺失页；[合成 .aix](../../reports/mooring-native.log#L6)更换临时引用后仍复用原输入不变的完整页。不能用实站文件时间推断逐页取图次数。通用冷取页表 502 不在队列修复范围。
- [独立反例与复判](../../reports/mooring-independent.md#L11)：首次响应缺 PNG 像素数据仍被签收、缩表后仍报上次进度，两项均复现后修复。最终版[反例断源实读](../../reports/mooring-probe-fixed.log#L9)六页正确；[四份实站归档本机回放](../../reports/mooring-captured.log#L6)共 56 页通过新增解码检查，未重跑整套实站。尚缺真机内存、耗时和系统回收场景。

### 2027-01-01 · 常用书架 → 精确续读 · 分版本独立证据归档

- 主验收仍为「常用书架 · 明确记住组合筛选」，不是把测试隔离当产品阶段。[正式报告](../../reports/sequence-independent.md#L5)与[六维看板](14-product-gaps.md)区分本次新观测、前轮原始证据和写手数据；本单没有改生产源码或测试。
- 早期常用候选：首次独立 `independent-shelf-audit/REPORT.md:7–17,64–93,101–127` 证明五作品混合架冷启重选2→0，真实Rust与浏览器进程同源重开、正确第3页续读；无桥换地址不恢复，换端口依赖模拟窄桥。初判exit2，P2-LATE-01原控件迟到未更新、P2-FONT-02大字说明仍15px，K1原生缺口保留。现存依据见[报告改前/改后](../../reports/sequence-independent.md#L112)，不是本次重跑。
- `abbd41b`：写手 `repair/HANDOFF.md:20–40,66–72` 修订通知与相对字号；独立 `independent-revised-audit/REPORT.md:89–109` 使用模块前就绪模拟桥复判迟到手选/失败/隐私、动态计数与真实阅读返回，两主题200%说明30px、行高48px。默认320宽/根15实际14.0625px代价仍在；原生未验。同期独立 `REPORT.md:41–88` 否决实图恢复：两话无锚点偏231.397/385.029px、HUD错位，同页确认归零；判读exit2。详见[实图历史](../../reports/sequence-independent.md#L102)及[书架范围](../../reports/sequence-independent.md#L120)。
- `9a6312a`：生产写手 `strip-restore/HANDOFF.md:58–106`、browser.jsonl和既存实拍是现存可核材料；独立复判会话的最终回复确认首开/换Rust PID再开为−0.227/+0.414 CSS px、原图与HUD3/5、同页确认保留、改页归零、取消不写。原独立树/报告/实拍已回收，仅保留已核对的[会话摘录](../../reports/sequence-independent.md#L108)，内部会话定位不随公开副本提供，不伪造报告路径；该次exit2，仍不签完整产品通过。
- 停线 `P2-END-01`：独立发现＋一轮修订共两次可追溯工作窗，修订内三次测试非零并非三项目周期。`short-tail/HANDOFF.md:13–20,35–51` 原版末图已完整可见仍HUD4/5、completed=false，退出换PID仍未完成；最后候选56/57，本地图片未挂出，五文件WIP `1e62e68` 不在当前候选祖先链。本单未执行其代码、复跑或修理。`P2-TAKE-01` 实现者采集＋独立复判两窗，独立三次无实际移动后停；旧话隔离不抵真实接管。退路/用户许可与有效输入恢复条件见[停线记录](../../reports/sequence-independent.md#L126)，本次归档不加轮次。

### 2027-01-01 · 2b5b8f2 · 方向隔离的本次新观测

- 起步干净新树精确为 `2b5b8f245fbc8ca44b6e4c0643789abb7dbf893e`，相对9a6312a仅 `rust-reader/scripts/chapter-resume/` 六个新增资产，产品代码不变；相对abbd41b正常Rust workspace/crates/src/依赖/锁差异为空。只读复用该版独立审计二进制，UI来自本树；没有构建、下载、浏览器或设备测试。[候选与命令](../../reports/sequence-independent.md#L13)。
- 本树新入口有锚点both **exit0**：同一Rust PID/独立空库，分页 `S::M-ltr` 和条漫 `S::M-webtoon` 各七位置，条漫第3页上/下篇0.375/0.625，每方向严格两次锚点定位，未读归零、迟到旧解码4→4写入。逐个核对46次真实HTTP身份；释放后独立只读SQLite仍有2作品/6章节，分页下篇0、条漫下篇0.625，第一方向快照和时间戳不被覆盖。[本次位置与交叉核验](../../reports/sequence-independent.md#L32)。
- 原 `abbd41b` 严格有锚点both **exit1**、13个已输出位置吻合后四次锚点读入失败保留；同候选上游完整无锚点日志只读核对exit0、14位置、0/0锚点，证据足够未复跑。前者不是被清库签绿，后者不计本次新运行。[原失败与对照](../../reports/sequence-independent.md#L94)。
- 本次DOM/像素/页表是合成VM，导航/位置/保存来自当前生产模块，HTTP/SQLite来自真实Rust；helper禁用HUD/手势视觉，不证明实图、原生或短尾。自有PID与回环listener已释放，合成库留存。六项仍未验证同条件竞品，不宣称超越。[适用范围](../../reports/sequence-independent.md#L84)。

### 2027-01-01 · 历史本机引用的可移交边界

- 干净源码未带十份旧本机报告，原 `node tools/product-check.mjs` 开工exit1、缺tandem-comparison.md#L13。按授权历史出处只读核对原产品与上游的十份原文一致，不复制全文、日志/图/包，不改检查器或历史标准。[正式历史事实索引H01–H10](../../reports/sequence-independent.md#L134)保留版本、原文件/行号、失败和限制；14指向真实已跟踪事实行，门禁可在提交中移交。
- 10前面更早的历史档案保持原文，未作全量迁移；其中原本机报告链接仍需原历史环境，不能把它们当作此源码提交新增的文件。H01–H10及本阶段报告是本次允许移交的精确范围，结构通过不等于产品验收通过。
