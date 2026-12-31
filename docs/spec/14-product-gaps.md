# 页间能否替代 Aidoku 和 Mihon？

**目标：全面超越 Aidoku 和 Mihon，并兼容两者漫画源。** 判断单位是读者做完一件事，不是功能名。[产品边界](01-product-and-platform-scope.md) · [各版证据](10-current-state-and-gaps.md) · [复核要求](09-build-test-and-acceptance.md)

## 六项对照 · 2026-12-31

状态只指该行指出的差距。落后可依据对方明确提供、页间可复现缺失的具体能力；持平或领先须在该格附同条件对照报告。未验证不等于没有能力。Android 对 Mihon，iPad 对 Aidoku；固定设备、系统、内容与来源版本、网络和缓存、视口与字体、起点和终点。比较成功率、操作、等待、误读和视觉，不跨设备算快慢。

| 维度 | 对 Aidoku | 对 Mihon | 竞品锚点与页间证据 | 下一决定性动作 |
|---|---|---|---|---|
| 真实漫画源兼容广度 | 未验证 | 未验证 | [Aidoku][A9] 支持 Suwayomi，[Mihon][MG] 可安装扩展。页间新增 [Comic Action 双生态同书实读](../../reports/tandem-comparison.md#L13)，[下载中断后两路都能接续](../../reports/mooring-comparison.md#L11)，只算一个站点；[Jump+](../../reports/confluence-handoff.md) 与[预热 Pepper&Carrot](../../reports/crosscurrent-handoff.md)为其他版本样本。Mihon 路径仍有部署成本，另有[首图失败](10-current-state-and-gaps.md#L92)。 | 来源引擎下一批按独立站点与语言选样，优先缺少整话证据的中文和条漫；记录实际版本、冷暖、检索及筛选、连续阅读和断源恢复。 |
| 阅读体验 | 未验证 | 未验证 | [Aidoku][A9] 跨章预取，[Mihon][MR] 跳过重复话与过滤话。页间已在[两种真实扩展](10-current-state-and-gaps.md#L148)从第 1 话读入第 2 话上篇，断源后从上篇读到下篇；同号分篇未误合并。 | 阅读器用同一长条和分页作品连读三话，核对错页、等图、退回原页与误触。尚缺同条件竞品实测。 |
| 界面设计 | 未验证 | 未验证 | [Aidoku][A8] 列表与多选、[Mihon][MC] 分类；页间[双主题入口](../../rust-reader/web-ui/js/state.js#L70)和[大字复验](../../reports/confluence-independent.md#L49)不证明整款更好看。 | 共享 UI 比较首屏找书、空架、长标题、窄屏与大字时主操作可见性；并排审图及盲找任务。 |
| 书架与追更 | 落后 | 未验证 | [Aidoku][A8] 可持久筛选，[Mihon][MC] 支持批量分类、[按来源调度更新][MV]。页间[书架组合筛选](../../reports/shelf-lens-comparison.md)仅保留本次访问；[追更直读](../../reports/next-read-comparison.md)在双译组样本上由两次点击减至一次，返回后四处未读数一致。 | 书架补跨次找回常用筛选；追更按同设备、同来源检查提醒时效和误读，不用点击数推断等待时间。 |
| 离线能力 | 未验证 | 未验证 | [Aidoku][A91] 可下载后续未读话，[Mihon][MV] 识别已下载章节。页间[从阅读器备读两段](../../reports/tandem-comparison.md#L15)，[实站中断后重开、断源续读](../../reports/mooring-comparison.md#L11)。[坏图和缩表反例](../../reports/mooring-independent.md#L11)已关闭；精确取图次数来自合成输入。 | 下载队列与原生壳：有设备与授权后，比较系统回收、重新打开、低存储失败与恢复；记录等待和内存。无新证据不重复桌面整套。 |
| 双端原生体验 | 未验证 | 未验证 | [Aidoku][AI] 支持 iPadOS，[Mihon][MV] 为 Android 基准；[页间升级记录](../../reports/crosscurrent-handoff.md)仅 x86_64 模拟器，ARM64 构建与桌面视口都不是实机。 | 原生壳：有 ARM64 设备及授权后核对返回、导入和恢复；具备 Xcode 后测 WKWebView 分屏、文件与生命周期，iPad Air 5 实机先征得同意。 |

## 当前主验收

复盘后以「下一步」重新选题，不重复下列已验路径。新阶段替换本节，上一阶段证据归入 10；清空旧复盘正文再开展新阶段。

- 阶段：下载中断 · 重启后接着下
- 维度：离线能力
- 最大差距：已完成的卷能离线读，未完成的队列能否跨进程只补缺页、保留原章节和暂停意图，尚无同条件证据。
- 用户收益：重开页间不用手动再找一遍原书；可信的已存页不重取，损坏页不混进离线卷，暂停的任务仍由读者决定何时继续。
- 验收动作：隔离书库同时保留已完成、部分下载、排队、暂停的任务，打断后换进程，逐页核对取图次数、章节键、队列与实际画面；区分 Aidoku 冷目录、Suwayomi 和夹具，完成后断源实读。

## 局部待办池

同一根因一行，保留稳定编号，改标题、换样本不重置。连续投入第二轮仍未解决，立即转待办。已停线的历史项无精确轮次记「历史」，不凭空估算。只有出现能区分原因的新输入才恢复，在原行记录新依据，原失败保留在 10。

| 问题 | 连续轮次 | 处置 | 责任模块 | 恢复条件 |
|---|---|---|---|---|
| SRC-01 · MANGA Plus v6 浏览 502，独立入口 200 仅 4 字节 | 历史 | 待办 | Aidoku 宿主 | 取得同版参考客户端或可比公开响应，区分响应内容和宿主解析。 |
| SRC-02 · WEBTOON / Naver 正文直连失败、已有代理对照可解码 | 历史 | 待办 | 正文传输 | 有新直连样本或经报备获准修改网络策略；不擅改代理。 |
| SRC-03 · Pepper&Carrot 冷目录、封面、原生文字搜索与 APK 转换 | 历史 | 待办 | Suwayomi 适配 | 有跨扩展共性反例、明确支持搜索的新扩展版本或可对照部署；不重复预热跑包。 |
| SRC-04 · 新实例未加载目录时按已知键直取页表返回 502 | 2 | 待办 | 来源引擎 | [下载队列](../../reports/mooring-aix-live.log#L6)已按原作品补齐章节上下文；[通用直取](../../reports/tandem-same-page.log#L6)未改。仅在有可复现的普通阅读入口冷取阻断或跨扩展同类证据时恢复。 |

## 阶段复盘

- 改前：[真实 .aix 在 1/12 页被打断](../../reports/mooring-aix-before.log#L4)后原话和排队项都失败；[夹具坏页与换图](../../reports/mooring-before.log#L7)被误当作正常页封卷。
- 改后：[两种真实扩展同站实读](../../reports/mooring-comparison.md#L11)重开后完成两段、暂停项不动，断源从上篇第 2 页读到下篇末页。可计数夹具只补不可信页；代价是首次取图多一次解码、旧临时页无可信凭据要重取。
- 独立证伪：[首轮拒绝收口，按原反例复判](../../reports/mooring-independent.md#L11)，首次响应缺失图像数据的 P1、缩表后进度失实的 P2 均关闭。主控执行程序，独立复核者设计反例、审原始结果与画面。
- 剩余差距：同站两条路径不代表来源广度。桌面测试不能替代移动端生命周期或同机竞品比较。最终解码修订另用[真实归档回放](../../reports/mooring-captured.log#L6)验证，不算新实站；同址同上下文换内容无法只凭本地记录识别。
- 下一步：优先补书架与追更中已证实落后的常用筛选。让读者跨冷启找回常用组合，也能一步看回全部；用同一混合书架比较旧版重筛步骤、空结果恢复和两种主题的大字可用性。真实来源下一批选独立中文站与条漫，不再以同站扩展数充当广度。

## 竞品资料

2026-12-31 核对官方资料。Aidoku 按功能引入版本，Mihon 以 v0.21.3 发布记录及在线指南为参照；文档只说明公开能力，不代表本机实测。

[A8]: https://aidoku.app/release-notes/v0.8/
[A9]: https://aidoku.app/release-notes/v0.9/
[A91]: https://aidoku.app/release-notes/v0.9.1/
[AI]: https://aidoku.app/
[MV]: https://github.com/mihonapp/mihon/releases/tag/v0.21.3
[MC]: https://mihon.app/docs/guides/categories
[MR]: https://mihon.app/docs/guides/reader-settings
[MG]: https://mihon.app/docs/guides/getting-started
