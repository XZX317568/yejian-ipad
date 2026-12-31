# 页间能否替代 Aidoku 和 Mihon？

**目标：全面超越 Aidoku 和 Mihon，并兼容两者漫画源。** 判断单位是读者做完一件事，不是功能名。[产品边界](01-product-and-platform-scope.md) · [各版证据](10-current-state-and-gaps.md) · [复核要求](09-build-test-and-acceptance.md)

## 六项对照 · 2027-01-01

状态只指该行指出的差距。落后可依据对方明确提供、页间可复现缺失的具体能力；持平或领先须在该格附同条件对照报告。未验证不等于没有能力。Android 对 Mihon，iPad 对 Aidoku；固定设备、系统、内容与来源版本、网络和缓存、视口与字体、起点和终点。比较成功率、操作、等待、误读和视觉，不跨设备算快慢。

| 维度 | 对 Aidoku | 对 Mihon | 竞品锚点与页间证据 | 下一决定性动作 |
|---|---|---|---|---|
| 真实漫画源兼容广度 | 未验证 | 未验证 | [Aidoku][A9] 支持 Suwayomi，[Mihon][MG] 可安装扩展。页间 [Comic Action 双生态实读](../../reports/sequence-independent.md#L140)只算一个站；[Jump+ 1.19 与首图失败](../../reports/sequence-independent.md#L142)、[预热 Pepper&Carrot 1.20 与限制](../../reports/sequence-independent.md#L143)分版本保留。兼容 .aix 和已配置 Suwayomi，部署成本仍在。 | 下一优先按不同独立站点选合规中文分页与条漫；授权、扩展/服务版本、冷暖可用条件及多话实读齐备才计覆盖，同站双扩展仍一站。不重做停线 SRC-01…04。 |
| 阅读体验 | 未验证 | 未验证 | [Aidoku][A9] 跨章预取，[Mihon][MR] 跳过重复话与过滤话。页间 [9a6312a 实图独立会话复判](../../reports/sequence-independent.md#L108)保留两话第3页精度与同页确认；[2b5b8f2 新观测](../../reports/sequence-independent.md#L7)是合成 VM＋真实 HTTP 方向隔离，不替代实读。[短尾](../../reports/sequence-independent.md#L128)和[接管](../../reports/sequence-independent.md#L129)停线仍阻断完整签收。 | 下一批独立站点样本连上书架到多话正文，记录实际错页、等图与返回；短尾仅等用户恢复许可，真实接管还须有效新输入。缺同条件竞品实测。 |
| 界面设计 | 未验证 | 未验证 | [Aidoku][A8] 列表与多选，[Mihon][MC] 分类。页间 [1.19 大字面板历史复验](../../reports/sequence-independent.md#L144)与[常用空态两主题修订复判](../../reports/sequence-independent.md#L120)各有范围；[默认320宽/根15的说明14.0625px](../../reports/sequence-independent.md#L122)代价保留。局部可达不证明整款更好看。 | 在对应环境与授权齐备后审首屏找书、空架、长标题、窄屏与系统大字的主操作可见性；同条件并排审图与盲找，不用桌面视口代原生。 |
| 书架与追更 | 未验证 | 未验证 | [Aidoku][A8] 可持久筛选，[Mihon][MC] 批量分类、[按来源调度更新][MV]。页间[旧临时组合](../../reports/sequence-independent.md#L145)曾具体落后；[明确常用的首次独立实读](../../reports/sequence-independent.md#L114)重选2→0，[迟到、隐私、计数分版本复判](../../reports/sequence-independent.md#L120)有效，双端冷启未签；[追更2→1](../../reports/sequence-independent.md#L146)仅合成样本。单项补齐不等于持平。 | 保持当前主验收；设备及授权齐备后从保存常用、原生重开到正确章节、返回计数核对。追更按同源检查时效/误读，不从点击数推断等待。 |
| 离线能力 | 未验证 | 未验证 | [Aidoku][A91] 可下载后续未读话，[Mihon][MV] 识别已下载章节。页间[精准备读两段](../../reports/sequence-independent.md#L140)、[同站下载恢复](../../reports/sequence-independent.md#L141)与[坏图/缩表反例复判](../../reports/sequence-independent.md#L147)保留历史限定结论；56页本机回放不是新实站或移动内存证据。 | 新样本优先补跨独立站点可离线的多话路径；原生设备/授权齐备后核对系统回收、低存储、等待和内存。无新证据不重复已有效桌面整套。 |
| 双端原生体验 | 未验证 | 未验证 | [Aidoku][AI] 支持 iPadOS，[Mihon][MV] 为 Android 基准。页间[1.20 x86_64 升级历史](../../reports/sequence-independent.md#L143)不抵实机；[常用书架 K1](../../reports/sequence-independent.md#L132)仍缺 Android WebView/WKWebView 的真实存储、生命周期及冷启。 | Android ARM64 设备与授权到位后核对返回/存储/续读；macOS/Xcode 到位后测 WKWebView 分屏/文件/生命周期，iPad Air 5 真机须先获授权。两端同为一等客户端。 |

## 当前主验收

- 阶段：源发现到三话 · 选对语言与空搜回页（待独立签收）
- 维度：真实漫画源兼容广度
- 最大差距：来源覆盖仍窄；已接入同名多语来源的读者在点选前看不到语言，来源文字搜索成功零命中又覆盖非空目录，无法直接按原词回页找正确作品。停线 SRC 不重做；三话实读所需环境、授权与样本由主控独立阶段提供。
- 用户收益：点选前认出中文，单源页头确认语言；空搜后一步带原词回最近非空页，按书名或作者找正确键，退出恢复原搜索、筛选与页码，无额外网络或手工清空重输。
- 验收动作：同输入保留公开基线 `2b5b8f245fbc8ca44b6e4c0643789abb7dbf893e` 的改前行为与修后Node合成交互、初始空页/重复空搜/旧请求/换范围/已成功搜索页及等待失败负例；再由主控另派独立实读审图，从发现选中文到正确原键多话目录及三话正文。Node不抵真实站、原生或竞品。语言来自元数据，zh不猜简繁；不硬编码来源、不持久化词、不改原键。阶段10/14复盘与--review由独立签收统一完成。
- 上阶段：常用书架明确筛选及2b5b8f2方向隔离的分版本结论保留于下方阶段复盘与 [10](10-current-state-and-gaps.md#L159)，原生冷启未签、短尾及真实接管停线不变。

## 局部待办池

同一根因一行，保留稳定编号，改标题、换样本不重置。连续投入第二轮仍未解决，立即转待办。已停线的历史项无精确轮次记「历史」，不凭空估算。只有出现能区分原因的新输入才恢复，在原行记录新依据，原失败保留在 10。

| 问题 | 连续轮次 | 处置 | 责任模块 | 恢复条件 |
|---|---|---|---|---|
| SRC-01 · MANGA Plus v6 浏览 502，独立入口 200 仅 4 字节 | 历史 | 待办 | Aidoku 宿主 | 取得同版参考客户端或可比公开响应，区分响应内容和宿主解析。 |
| SRC-02 · WEBTOON / Naver 正文直连失败、已有代理对照可解码 | 历史 | 待办 | 正文传输 | 有新直连样本或经报备获准修改网络策略；不擅改代理。 |
| SRC-03 · Pepper&Carrot 冷目录、封面、原生文字搜索与 APK 转换 | 历史 | 待办 | Suwayomi 适配 | 有跨扩展共性反例、明确支持搜索的新扩展版本或可对照部署；不重复预热跑包。 |
| SRC-04 · 新实例未加载目录时按已知键直取页表返回 502 | 2 | 待办 | 来源引擎 | [下载队列事实](../../reports/sequence-independent.md#L148)已补齐原作品上下文；[通用直取502](../../reports/sequence-independent.md#L149)未改。本单不重做；仅有普通阅读入口冷取阻断或跨扩展新证据才恢复。 |
| P2-END-01 · 短末图完整可见仍4/5且未读完 | 2 | 待办 | 阅读器终点 | [原缺陷与停线](../../reports/sequence-independent.md#L128)保留，独立发现＋一轮修订两窗，修订内三次非零不是三轮。用户决定恢复后处理本地输入缺口，再独立核对末图、完成、坏图、重开与计数；退路为原目录/跳页及显式已读，不算自动完成通过。 |
| P2-TAKE-01 · 迟到期间真实滚轮或触摸接管缺有效输入 | 2 | 待办 | 阅读器输入与独立验收 | [无效采集与三次未移动](../../reports/sequence-independent.md#L129)停线；两窗为实现者采集＋独立复判，当前归档不加轮次。须用户恢复许可及可证实际移动的新输入，再验迟到前后位置/保存/后续输入；旧话隔离和合成scrollBy不代验。 |

## 阶段复盘

以下保留上阶段常用书架的历史复盘；源发现到三话的本轮复盘、独立结论与 `--review` 在独立签收阶段统一追加，不以写手 Node 结果改写旧结论。

- 改前：[旧临时组合与首次常用前后实读](../../reports/sequence-independent.md#L114)明确冷启重选2次；[abbd41b实图否决](../../reports/sequence-independent.md#L104)保留231.397/385.029px偏移，[原有锚点both exit1](../../reports/sequence-independent.md#L96)保留共键导致四次读入，不能清库抹掉。
- 改后：[常用迟到/大字修订的分版本实证](../../reports/sequence-independent.md#L120)可采纳限定结论；[9a6312a独立会话](../../reports/sequence-independent.md#L108)记录−0.227/+0.414px、HUD3/5及同页确认。[2b5b8f2本次14位置与落库](../../reports/sequence-independent.md#L76)仅证明同进程两身份并存，产品代码不变；不宣称全部当前复跑。
- 独立证伪：[本次新观测与交叉核验](../../reports/sequence-independent.md#L7)、[原失败及上游对照](../../reports/sequence-independent.md#L96)写入正式报告，不是实现者绿色汇总。[实图独立旧树已回收](../../reports/sequence-independent.md#L108)，仅保留已核对的会话摘录，公开副本不提供内部会话定位；结构门禁不替代产品签收。
- 剩余差距：[原生K1](../../reports/sequence-independent.md#L132)、[短尾](../../reports/sequence-independent.md#L128)与[真实接管](../../reports/sequence-independent.md#L129)继续待验/停线，[默认窄屏14.0625px](../../reports/sequence-independent.md#L122)代价保留。来源覆盖仍窄、预热/搜索/部署限制与SRC失败未消失；没有同条件竞品成绩，不标持平或领先。
- 下一步：[回到来源广度与多话日常路径](../../reports/sequence-independent.md#L140)：选不同独立站点的合规中文分页与条漫，先齐授权、版本和可用条件，再从书架实读多话与离线；停线SRC不重做。原生等设备/环境与授权，短尾和真实接管等用户决定及有效新输入，不由未答复推定许可。

## 竞品资料

沿用2026-12-31已核对官方资料，本轮未联网研究。Aidoku 按功能引入版本，Mihon 以 v0.21.3 发布记录及指南为参照；公开功能定位不代表本机实测。

[A8]: https://aidoku.app/release-notes/v0.8/
[A9]: https://aidoku.app/release-notes/v0.9/
[A91]: https://aidoku.app/release-notes/v0.9.1/
[AI]: https://aidoku.app/
[MV]: https://github.com/mihonapp/mihon/releases/tag/v0.21.3
[MC]: https://mihon.app/docs/guides/categories
[MR]: https://mihon.app/docs/guides/reader-settings
[MG]: https://mihon.app/docs/guides/getting-started
