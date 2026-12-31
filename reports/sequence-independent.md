# 书架 → 续读 · 独立复判与六维阶段复盘

历史实证日期：**2027-01-01（Asia/Shanghai）**。下文“本次/本单”均指该次独立证据归档，不代表源发现改动的本地制备或新验收。独立复核人未参与前述产品实现，该次只写证据与规格复盘；生产源码和测试零改动。

## 结论：方向隔离成立于本次输入，产品验收仍有缺口

`2b5b8f2` 的新有锚点入口在一个真实 Rust 进程、一份新空白合成库中完成分页与条漫两方向。独立逐项核对 14 个位置、46 次 HTTP 请求身份、4 次锚点定位输入，并在进程释放后只读查询 SQLite：两条作品、六条章节并存，第一方向的完整已记录状态及时间戳没有被后一方向覆盖。本次未发现方向隔离反例。

主验收仍是 **常用书架 · 明确记住组合筛选**。前轮共享 UI 实读已经证明找书负担下降，以及迟到常用、大字空态的修订效果；本次没有重跑书架、浏览器或原生矩阵。`2b5b8f2` 只改变验收资产，不能被记成新增产品功能或新的全面实读通过。

产品阶段不签双端迁移完成，也不标持平或领先：Android WebView / iPad WKWebView 冷启动未签收，短尾 `P2-END-01` 仍是已知缺陷，真实滚轮/触摸接管仍待有效输入。后两项维持用户停线，未复跑、诊断或修理。结构门禁通过只表示链接和复盘可移交。

## 一、本次候选及可复跑入口

- 该次独立归档从干净本地工作树起步，`git status --porcelain` 为空；HEAD 精确为 `2b5b8f245fbc8ca44b6e4c0643789abb7dbf893e`，上游指定分支也指向该提交；内部工作分支标识已省略。
- `git diff --name-status 9a6312a HEAD` 只有 `rust-reader/scripts/chapter-resume/` 六个新增文件：`README.md`、`reader-sequence.mjs`、`run-sequence.mjs`、`sequence-options.mjs`、`sequence.test.mjs`、`sql-store.mjs`。生产代码不变。
- `git merge-base --is-ancestor 1e62e68 HEAD` 返回 **1**：五文件短尾隔离 WIP 不在祖先链，也未引入本候选。
- `git diff abbd41b HEAD -- Cargo.toml Cargo.lock rust-reader/Cargo.toml rust-reader/Cargo.lock rust-reader/crates rust-reader/src` 返回 **0，差异为空**；完整候选差异另列于本机记录。正常 workspace、crates、src、依赖和锁未裁剪，原 `app/rust/sync_host` 路径依赖保持原样。
- Rust 复用的是前轮 `abbd41b` 独立审计构建的 `yejian-desktop.exe`，不是旧 aidoku-next 后端；Rust 本体未变，UI 取本单树的 `9a6312a` 产品内容。没有 Cargo、构建、下载、打包、安装或真机操作。

环境为 Windows / Node **v24.16.0**。调用者先核实本地既有二进制与上述 Rust 源码一致，将其绝对路径赋给 `$backendExe`；路径只留本机，不写入项目证据。仓根单命令：

```powershell
node rust-reader/scripts/chapter-resume/run-sequence.mjs --backend-exe "$backendExe" --root . --direction both > .scratch/sequence-anchors.log 2>&1
$LASTEXITCODE
```

本次返回 **0**，命令耗时 **0.8993678 秒**（仅记录本机执行，不作性能比较）。启动参数为 `--no-open --port 0 --ui-dir <本树 UI> --data-dir <原子新建合成目录>`；无 `--lan`、无 seed、无命令行令牌。每次新建库，不接入旧库或已有服务。

开跑前 D 盘可用 **184.407 GiB**，cargo/rustc/桌面后端/录制等重任务清单为空。本次仅短时 IPv4 回环；`ready` 与 `released` 对应同一 PID **6976**，测试端口 **53306**。收尾实际查到该 PID 不存在、该端口 listener 数 **0**。合成库及 WAL 保留，没有删除、清库或重置其他资源。

## 二、新观测：实际位置、身份和锚点

三个章节键是 `one / two-upper / two-lower`，上、下篇同号 2，各话五页；页号下表按程序 **0 起**。条漫槽高为合成 800，定位像素为确定性 16×16；不是实图解码后几何。两方向顺序运行，不重启 Rust。

| 动作 | 实际章节 / 页 | 分页比例 | 条漫比例 | 本次原始日志行（分页 / 条漫） |
|---|---|---:|---:|---|
| 打开第一话 | one / 0 | 0 | 0 | 7 / 43 |
| 第一话读到第 5 页 | one / 4 | 0 | 0 | 10 / 46 |
| 进入上篇第 3 页 | two-upper / 2 | 0 | 0.375 | 14 / 50 |
| 进入下篇第 3 页 | two-lower / 2 | 0 | 0.625 | 18 / 54 |
| 退出重开下篇 | two-lower / 2 | 0 | 0.625 | 23 / 59 |
| 返回较早的上篇 | two-upper / 2 | 0 | 0.375 | 28 / 64 |
| 手动未读后重开 | two-upper / 0 | 0 | 0 | 34 / 70 |

独立核对的预期来自固定章节次序、页号、0.375/0.625 输入和另写的奇偶像素生成规则，不仅读取脚本的 `summary` 或复制 `expected`。14 个实际元组及锚点全等，原 `misses=[]`；没有改变原断言、容差或业务算法。

### 46 次真实请求分别落在自己的作品

| 作品键 | 实际 GET | 实际 PUT | 实际 PATCH | 请求中的身份 |
|---|---:|---:|---:|---|
| S::M-ltr | 16 | 7 | 1 | source_id=S，manga_key=M-ltr |
| S::M-webtoon | 14 | 7 | 1 | source_id=S，manga_key=M-webtoon |

GET 路径逐个解析 query；PUT/PATCH 逐个核对日志中的 body 身份。分页额外两次 GET 是条漫开始、结束时核对前一方向，原始行 40、73。两次初始空状态分别在行 3–4、38–39；没有删除接口。页表由合成 API 提供，但其调用也在源码中断言同一 source/manga，生产打开与保存保持该身份。

有锚点组**每方向严格两次定位**，依次下篇、上篇：均为页索引 2，各收到本话完整五个 URL（`synthetic/two-lower/0…4`、`synthetic/two-upper/0…4`）；与实际原锚点内容逐字符核对，上下篇不同。原始行 29、65，未忽略多读入。独立规则为章节序号×5＋页索引＋1 的 bit mask，对 256 个样本做奇偶校验后编码；核对的是既有 v1 描述而非新协议。

第一话第 3 页的旧解码被持有，到下篇同页索引后才放行：原旧会话销毁，两个方向 `writesBefore=4 / writesAfter=4`（行 19、55），没有新增旧话写入。手动未读由真实 PATCH 完成，生产解析结果严格为 `{page:0,count:0,fraction:0}`（行 30–35、66–71）。之后重新打开并成功读第 1 页会产生新阅读状态；最终数据库 `explicitly_unread=false`，不能把它误称为仍保持未读标志。

### 进程释放后的 SQLite 交叉核验

独立 `DatabaseSync(path,{readOnly:true})`，并设 `PRAGMA query_only=ON`；未作 checkpoint 或写库。查询 `online_works`、`chapter_read_states`，按 work_key/章节键/页/页数/时间戳关联 `chapter_positions` 与 `chapter_anchors`；不是再调用生产 GET 或 `SqlStore` 模型。

| work_key | chapter_key | current_page | page_count | page_fraction | completed |
|---|---|---:|---:|---:|---|
| S::M-ltr | one | 4 | 5 | 0 | true |
| S::M-ltr | two-upper | 0 | 5 | 0 | false |
| S::M-ltr | two-lower | 2 | 5 | 0 | false |
| S::M-webtoon | one | 4 | 5 | 0 | true |
| S::M-webtoon | two-upper | 0 | 5 | 0 | false |
| S::M-webtoon | two-lower | 2 | 5 | 0.625 | false |

两条作品最终都是最近上篇 / 页 0 / 页数 5 / 比例 0，total_chapters=3、unread_count=2。逐字段与原始 `online-state`（行 37、75）一致，包括章节锚点及时间戳。分页 one、上篇、下篇 updated_at 分别为 **1798749709222、1798749709259、1798749709246**；条漫结束后只读库仍是这三值。

**区分串用状态的反例条件**：同一个下篇键在两方向必须同时留下 **0 / 0.625**，并保持分页完整旧快照；只看两条作品最近页 0 会掩盖覆盖。实际数据库保留这对不同值，第一方向状态与最初行 37 的快照全等，行 74 的隔离结论获得独立落库支持。若以后同一输入出现单一 work_key、分页变为 0.625、旧时间被改或四次锚点读入，应按方向隔离反例返回非零，不清库或改期待后重试。

只读复查可用本次 `released.dataRetained` 定位自己的合成库，再运行以下命令；不要指向用户库：

```powershell
node --input-type=module -e "import{DatabaseSync}from'node:sqlite';const d=new DatabaseSync(process.argv[1],{readOnly:true});console.log(d.prepare('SELECT s.work_key,s.chapter_key,s.current_page,s.page_count,p.page_fraction,s.completed,s.updated_at FROM chapter_read_states s LEFT JOIN chapter_positions p ON p.work_key=s.work_key AND p.chapter_key=s.chapter_key AND p.page=s.current_page AND p.page_count=s.page_count AND p.state_updated_at=s.updated_at ORDER BY s.work_key,s.chapter_key').all());d.close()" "$dataDir/yejian_v6.sqlite3"
```

### 六文件没有偷换生产调用

身份只有 `sequence-options.mjs:29–38` 按方向生成；`reader-sequence.mjs:128–166,172–174,228–248` 将它传给打开、页表、PUT、GET、逐话解析和 PATCH。`run-sequence.mjs:15–21,49–70` 原子新建库、同一实例承接两方向并释放自有资源；未在方向之间清读数。

实际加载本树 `reader.js`，导航由 `reader-navigation.js` 的原事件执行：生产 `reader.js:3673–3683` 接跳页/切章，`:2866–2889` 取原 `chapterPosition`，`:3088–3110` 保存来源/作品/原话/页内比例。Rust 原路由 `routes/online_works.rs:166–197,313` 使用真实存储；`online_shelf.rs:634–669,750–753` 原事务写章节、锚点、逐话比例，`page_anchors.rs:43–64` 按原元组 GET。

VM 只读复用 `reader-progress.test.mjs` 第一条测试前的 helper，不执行旧测试用例。该 helper 的 `updateHud`、手势绑定、视觉偏好等是 no-op；页表、DOM、时钟、画布/图像均有合成替身。因此这里验证原导航/位置/保存与真实 HTTP，**没有 HUD 审图、真实手势、真实图高变化、真实来源或原生结论**。`SqlStore` 只用于无真实 backend 的模型分支，本次没有执行它的写库路径。

## 三、前轮原始证据：失败和修订分版本保留

### 原有锚点 both 失败没有被改成绿色

`abbd41b` 独立审计 `REPORT.md:72–81` 与原 `strict-with-anchors.log:24–108`：原 `--direction both --backend ...` 有锚点组 **exit 1**，13 个已输出位置吻合，随后固定两次 anchorReads 的断言看到四次而失败。原两方向共用 `S::M`，分页状态进入条漫首次切章；这是当时失败来源的判断，原失败完整保留。本次没有执行或改写旧脚本、旧日志。

同轮另一个空库的无锚点 both **exit 0、14 个位置**，原单条漫隔离 **exit 0、7 个位置**；均为合成 VM＋真实 HTTP，不能抵消当时实图否决。

同候选 `2b5b8f2` 的上游完整 `strict-no-anchors.log:1–79` 本次只读核对：两方向各七个实际位置，0/0 次锚点读入，迟到旧图不增写、未读归零、第一方向保留，`sequence-exit` 行 77 为 **0**，`released` 行 79。原 `VALIDATION.md:3–20` 的版本与运行范围吻合；证据足够，未新开无锚点重复运行。这是上游观测，不计入本次新运行数量。

### 实图恢复：abbd41b 的否决与 9a6312a 的限定复判

原 `abbd41b` 审计 `REPORT.md:41–68`：800×2400 两话，保存上篇 0.375、下篇 0.625；无锚点重开色线偏 **231.397 / 385.029 CSS px**，下篇 HUD 已为 4/5，超过 ≤4 CSS px 标准。另有同页确认归零的条件性残差。原判读 **exit 2**，不撤回这一版本的失败。

生产写手 `9a6312a` 的 `strip-restore/HANDOFF.md:58–106`、`browser.jsonl:1–5,14–15` 与既存实拍记录了修订后的原键、色线、同页/改页/取消；实现者的合成 WheelEvent＋scrollBy 不充当独立真实手势证明。

该次通过会话记录只核对独立复判的最终回复，内部会话标识已省略：回复确认 HEAD `9a6312a`，两话首开、退出并更换 Rust PID 后再开，上篇 **−0.227**、下篇 **+0.414 CSS px**，原图与 HUD 都为 3/5；同页确认保留比例、改页归零、取消不写。原报告 `REPORT.md:38–65` 的工作树与实拍已经回收，**只保留已核对的会话摘录，公开副本不提供内部会话定位或不存在的报告链接**。该次独立判读 **exit 2**，因短尾和用户接管仍不能签全通过。

## 四、书架到续读：主验收的收益与仍需签收的环节

### 改前：没有持久组合，需要重选两次

首次常用候选前的共享组合仅保留本次访问。首次独立 `independent-shelf-audit/REPORT.md:7–17,64–93` 用五作品混合架核对：找在读且离线可读作品，冷启需重选 **2 次**；显式保存后为 **0 次**重筛。实际读目标第 2→3 页，返回条件保留，重开到正确第 3 页；同名未下载作品和同名缺下载话未误开。这是该阶段同条件前后证据，不是竞品比较。

### 改后：明确常用有效，迟到控件与大字已分版本复判

首次独立报告区分同源真实 Rust＋浏览器进程重开、换端口无桥与模拟窄桥：同源重开可恢复；无桥换地址不恢复；换端口恢复依赖宿主模拟桥。Android/iPad 形状的模拟不等于 SharedPreferences / UserDefaults / 原生生命周期。初次判读 **exit 2**，发现 `P2-LATE-01` 原常用控件未更新和 `P2-FONT-02` 200% 说明仍 15 CSS px（原报告 101–127 行）。

修订 `abbd41b` 的写手 `repair/HANDOFF.md:20–40,66–72` 提供通知分流与局部相对字号；独立 `independent-revised-audit/REPORT.md:89–109` 再用**模块前就绪**的模拟窄桥核对初导航：1900ms 迟到、手选早于回执，已读条件/焦点保留而正确使用/取消立即出现；无编辑自动恢复，失败不误报。两主题 320×798、200% 说明 **30 CSS px**、行高 **48 CSS px**、水平溢出 0，救援/取消可达。

同次独立还核对真实 Rust 无痕 `persisted=false`、新私密合成身份无记录，动态库存在读 **1→2**、未读 **2→1**；真实本地阅读末页并返回后在读 **2→1**、已读 **1→2**。不能用 host fetch 后的旧 DOM 代替正常阅读返回。默认 320 宽、根字号 15 时，说明实际 **14.0625 CSS px**；保留这一代价，不复述“所有默认窄屏都为 15px”。

本次 Git 核对 `abbd41b..2b5b8f2` 的书架修订源码未变，但没有重新跑上述矩阵。可采纳分版本的限定结论：书架找书已经有明确改善，精确续读在 `9a6312a` 样本有独立会话复判；**书架 → 多话 → 短尾读完 → 原生重开**这一整条日常迁移路径仍未签收。

## 五、停线缺陷、退路与恢复条件

- **P2-END-01（累计两次可追溯工作窗：独立发现＋一轮修订）**：独立会话末图占视口 80.95%、整张可见、无下一卡，仍 HUD 4/5、completed=false。另树 `short-tail/HANDOFF.md:13–20` 在 9a6312a 原版再次留存：391×844，末图高 683.547、top 70.860 / bottom 754.407 CSS px，保存 current_page=3、比例约 0.94，退出换 PID 仍未完成。修订轮内三次候选测试非零，最后 **56/57**，本地图片未挂出；三次测试不是三个项目周期。五文件 WIP `1e62e68` 不在本候选，不能标解决。
- **P2-TAKE-01（累计两次可追溯工作窗：实现者采集＋独立复判）**：写手无效输入保留于 `strip-restore/browser.jsonl:6–10`；独立最终回复中三次输入均无实际移动，已停。旧话迟到隔离通过、合成 WheelEvent 或程序化 scrollBy 都不能替代真实滚轮/触摸接管。当前仅归档，不增加复跑轮次。
- **退路**：保留 9a6312a 的精确恢复成果，读者仍可用原目录/跳页及已有显式已读操作；显式标已读不代表短尾自动完成已修好。真实输入接管未签时，不承诺迟到重排期间手势接管可靠。
- **恢复条件/责任**：短尾由用户先决定是否恢复，再由阅读器负责人解决本地夹具输入缺口并取得同样本真实完成、坏图拒绝、退出重开与书架计数的独立实读。接管须先有可证实际移动的有效新输入和用户恢复许可，再核对迟到前后位置、后续输入与保存。未答复不算许可。
- **K1 原生待验**：交付主控取得对应 Android 设备、macOS/Xcode / iPad 环境及必要授权后，核对两端真实存储、服务端口变化、系统回收、取消/失败、大字及正确续读；本单不触设备或安装。没有加入新的功能承诺。

## 六、可移交的历史事实索引（不是历史报告搬迁）

开工原门禁缺十个直接历史引用。按授权的 `history-local-only.json` 逐项只读检查原产品 `reports/` 与上游 `reports/`：十份原文均存在且文本一致。以下保留必要的版本、文件名、原行号、限制和失败；不复制原报告、日志、正文图或安装包。看板链接直接指向这些已跟踪事实行；10 的更早全量档案不在本单迁移范围。

| 索引 | 原证据文件与行号 | 已核实历史事实与适用边界 |
|---|---|---|
| H01 | tandem-comparison.md:13–28 | 2026-12-31 共享开发树，Comic Action 同站同书：Aidoku ja.comicaction v2、Mihon 1.6.3（106003，经 Suwayomi v2.4.2373）。各得 246 部，后者筛选 30→重置246；在线首话28/28，分篇12＋16页、断源续读、保留4个键和1未读。首轮取样 exit1、后续同设置对照一致；新实例未读目录直取页表502仍保留。两扩展只算一个站点，桌面不是原生或同机竞品。 |
| H02 | mooring-comparison.md:11–27 | 2026-12-31 同站开发树：Aidoku旧中断停1/12、下一项0/0、缺URL；恢复后两路12/12、16/16、原暂停不动，断源冷读从上篇第2页到下篇末页。Mihon未采旧版实站基线；mtime不算请求计数。坏图/缩表原反例经后续修订复判，本机56页解码回放不是再次实站下载，移动内存/回收未验。 |
| H03 | confluence-handoff.md:7–22,34–37 | 1.19.0-folio/36：Jump+ ja.shonenjumpplus v3桌面同作锁定话23→8，单话83/83在线、下载、停源后复核，重启第2页；不是多话全生态。MANGA Plus v6浏览502，独立三个入口HTTP200各4字节后消息失败、exit101，根因未定。1.16 WEBTOON/Naver首图直连超时；已有代理对照成功不算页间成功，不改线路。 |
| H04 | crosscurrent-handoff.md:7–24,74–83 | 1.20.0-folio/37：预热Suwayomi v2.4.2373＋Pepper&Carrot1.6.2签名JAR，中文筛选13→15，两种语言首话各6/6在线/下载/断服复读，第2页重启恢复；中文第4页原20,019ms/502→24,135ms成功。仍有冷目录、封面（10/23、16/24失败）、原生文字搜索和APK转换失败。同站两语不是两个站；仅x86_64模拟升级，不是ARM64/iPad实机。 |
| H05 | confluence-independent.md:49–55 | 1.19开发树独立定向复验，360×800、根32：来源标签32、警告28、标签触点最小49；画质/底部文字28、高64/48，操作可达、exit0。只修该版偏好面板大字，不能代签当前整款视觉或书架空态。 |
| H06 | shelf-lens-comparison.md:3–21 | 2026-12-31临时组合阶段，HEAD8bd633f加当时改动：三本混合架，候选排除未读本地卷，读第3页返回仍保持搜索/组合，断源请求0；换主标签或重载清空，未新增持久筛选。它支撑旧版相对Aidoku持久筛选的具体落后，不能据此继续断言当前缺该能力。 |
| H07 | next-read-comparison.md:3–30 | 2026-12-31追更直读开发树，不在1.20包：真实Rust＋Chrome＋合成Suwayomi双译组，未读正文2次点击→1次，四处计数与服务端一致；断源续读，7个原键/别组进度保留。早期新话提示、过早队列断言和确认期间切组反例均保留，最终在线/本地切组对照修复。画面确认样本会额外一次，不从点击数推断速度。 |
| H08 | mooring-independent.md:3–15 | 2026-12-31独立设计、主控串行执行并由复核者查原始证据。首次无IDAT PNG被签收（P1）、缩表误报旧3/6（P2）；修订后六页实读正确、缩表2/6并失败、后项完成，两项限定关闭。目录完全不可用时保守0仅源码依据，无动态实证；未量化移动峰值或全格式，也未另起独立进程重跑。 |
| H09 | mooring-aix-live.log:4–17 | 原作品下载队列在1/12中断，新进程未再浏览目录即完成12/12和16/16，手动暂停保留；停源冷读到两段末页、无暂停话新进度，exit0。只关闭隔离来源，文件时间不是逐页取图计数；该修复限下载队列补上下文。 |
| H10 | tandem-same-page.log:5–12 | 新实例安装同版ja.comicaction v2后直接取目标话页表，status502、pages_failed、exit1。通用冷直取接口未因下载恢复修订而补目录；不推断本地已下载章节不可读，不重做SRC-04。 |

双方官方功能定位保留在 14 的 Aidoku 0.8/0.9/0.9.1、Mihon v0.21.3 与指南引用。沿用 2026-12-31 的资料核对，不冒充本次联网更新或同机比较。Android 对 Mihon、iPad 对 Aidoku；六维目前均未取得足以签持平/领先的同条件证据。

## 七、本次核验与本机证据索引

以下路径相对本单仓根，只有本机原始记录；正式依据是上文已跟踪的数值、条件和原证据定位。

| 本次命令/动作 | 返回码与结果 | 本机记录 |
|---|---|---|
| 原版 node tools/product-check.mjs（开工） | 1，缺 tandem-comparison.md#L13；原错误保留 | .scratch/sequence-independent/product-check-start.log:1 |
| 新入口 --direction both（有锚点） | 0，14位置、两身份、同一Rust；0.8993678秒 | .scratch/sequence-independent/strict-with-anchors.log:1–79；run-result.txt |
| 独立只读 SQLite＋原始请求交叉核验 | 0，46请求、2作品/6章节、旧快照/比例/锚点一致 | .scratch/sequence-independent/crosscheck-final.log；crosscheck.json；crosscheck.mjs |
| 十份历史原文＋上游完整无锚点日志只读检查 | 0，十份一致；无锚点14位置、0/0锚点、原exit0 | .scratch/sequence-independent/history-inspection.json；history-inspection.log |
| 自有PID/端口释放检查 | 查询成功，无PID/无listener；只读库保留 | .scratch/sequence-independent/release-check.txt；resources.log |

版本前提记录：`.scratch/sequence-independent/premise.log`、`upstream-ref.txt`、`product-unchanged.log`、`rust-reuse-diff.log`、`candidate-since-abbd.log`。源码调用索引另存本机；首次索引曾引用不存在的 routes/online.rs，随后按实际 routes/online_works.rs 核对，不作为产品失败。首次独立交叉核验的控制台误写48请求，已按逐项计数修正为46；原日志保留，实际校验结果未变。

未运行生产/历史测试全套、Cargo 或浏览器：本单指定验收为新入口及上述独立数据复核。前轮构建、测试、实图或会话判读的返回码只归属于各自版本；本次没有借用为新通过。

本地文档门禁、diff和提交状态收尾结果见本报告末节；没有推送、PR、合并、发布或远端Git操作。

## 八、正式收尾

收尾只提交本报告与规格 00/10/14 的精确文本清单。产品源码、测试、门禁工具和十份历史原文均未改动；本阶段剩余差距及下一动作已写入 14 的五项复盘。

- `node tools/product-check.mjs`：**exit 0**，原版开工结构检查通过；日志 `.scratch/sequence-independent/product-check-delivery.log`。
- `node tools/product-check.mjs --review`：**exit 0**，原版五项复盘结构检查通过；日志 `.scratch/sequence-independent/product-review-delivery.log`。开工原始exit1仍在，不以另一树未跟踪历史文件撑门禁。
- `git diff --check`：**exit 0**；三项收尾检查计时 **0.2197549 秒**，日志 `.scratch/sequence-independent/delivery-check-results.txt`、`diff-check-delivery.log`。
- 提交前 `git status --porcelain` 精确为：`M docs/spec/00-index.md`、`M docs/spec/10-current-state-and-gaps.md`、`M docs/spec/14-product-gaps.md`、`?? reports/sequence-independent.md`；`git log -1 --oneline` 为 `2b5b8f2 test(reader): isolate chapter sequence identities by direction`。本地提交后的实际HEAD、干净状态及提交内引用检查留在本机记录与交付回复，不伪造自引用提交号。
- 产品残余仍为K1原生未签、P2-END-01缺陷停线、P2-TAKE-01有效输入待验及来源广度不足；结构exit0不改变这些状态。下一优先是不同独立站点的合规中文分页/条漫多话实读输入，当前不联网、不复跑停线项。
