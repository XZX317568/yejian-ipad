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

- 阶段：常用书架 · 明确记住组合筛选
- 维度：书架与追更
- 最大差距：混合书架里，读者跨次找回在读且离线可读的书仍要重选两次；现有筛选仅保留本次访问。
- 用户收益：明确记作常用后重开直接按当前书架重筛，一步暂看全部；永久取消和临时查看语义分开，无保存者仍显示全部。
- 验收动作：同一隔离合成混合书架、真实 Rust 与共享 Web UI，采改前及候选的跨进程冷启、换端口桥模拟、正确正文页与返回、动态计数、空态出口及双主题窄屏大字；只持久化阅读枚举和离线布尔值，拒绝无痕、非法值、迟到回执与失败误报。Android/iPad 原生实测由独立验证另行取得。

## 局部待办池

同一根因一行，保留稳定编号，改标题、换样本不重置。连续投入第二轮仍未解决，立即转待办。已停线的历史项无精确轮次记「历史」，不凭空估算。只有出现能区分原因的新输入才恢复，在原行记录新依据，原失败保留在 10。

| 问题 | 连续轮次 | 处置 | 责任模块 | 恢复条件 |
|---|---|---|---|---|
| SRC-01 · MANGA Plus v6 浏览 502，独立入口 200 仅 4 字节 | 历史 | 待办 | Aidoku 宿主 | 取得同版参考客户端或可比公开响应，区分响应内容和宿主解析。 |
| SRC-02 · WEBTOON / Naver 正文直连失败、已有代理对照可解码 | 历史 | 待办 | 正文传输 | 有新直连样本或经报备获准修改网络策略；不擅改代理。 |
| SRC-03 · Pepper&Carrot 冷目录、封面、原生文字搜索与 APK 转换 | 历史 | 待办 | Suwayomi 适配 | 有跨扩展共性反例、明确支持搜索的新扩展版本或可对照部署；不重复预热跑包。 |
| SRC-04 · 新实例未加载目录时按已知键直取页表返回 502 | 2 | 待办 | 来源引擎 | [下载队列](../../reports/mooring-aix-live.log#L6)已按原作品补齐章节上下文；[通用直取](../../reports/tandem-same-page.log#L6)未改。仅在有可复现的普通阅读入口冷取阻断或跨扩展同类证据时恢复。 |

## 阶段复盘

候选实施及针对性证据由本单交付。独立证伪由用户另派；取得报告后再补本节并运行 --review，不自签、不改六项竞品等级。上一阶段下载中断的原始证据保留在 10:153–157 及原 reports/mooring-*，本轮不重复下载恢复。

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
