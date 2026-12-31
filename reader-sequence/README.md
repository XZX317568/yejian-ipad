# Reader sequence：第三话返回的独立专项报告

## 结论：能接回第三话，但返回较早的半读话会丢长条页内位置

真实产品基线是 `D:/Documents/aidoku-next`，分支 `work/yejian-cross-reader`，HEAD `8bd633f` **另加当前未提交的 Folio 实现**。本单直接读取这棵产品树，不把隔离树的旧 HEAD 当作实现。

同作品三条正序章节键为 `one`、`two-upper`、`two-lower`；话号分别为 1、2、2，每条五页。后两条是同号上、下篇，页内图案不同。

- 分页：返回第三条与再选第二条均接回正确章键、第 3 页及对应画面锚点。
- 长条：退出并重开接回第三条第 3 页的 62.5%；从目录再选第二条时，仍是正确章键、第 3 页、原画面锚点，**37.5% 却变成 0**。在本夹具的 800px 页高下倒退 300px，需要重新滚动找回。
- 第一话第 3 页的真实挂载节点延迟 `Image.decode`，直到第三条正在读同页号才完成；两模式的写入数量和内容均不变，没有覆盖第三话、跳话或串用锚点。

这不是打不开正文的硬阻断。上述合成输入证明了现有 JavaScript 和当前 API 响应形状下的页内位置丢失；没有浏览器、Rust 运行时、真机或实站验收结论。

## 复跑：严格回归会明确报失败

Node v24.16.0，无依赖安装、网络、服务或构建。可以从本工作树根目录执行；`--root` 指向待测的真实产品树。

```powershell
node reader-sequence/reader-sequence.mjs --root D:/Documents/aidoku-next --direction ltr
# 当前基线 exit 0，分页的 6 个检查点均符合预期。

node reader-sequence/reader-sequence.mjs --root D:/Documents/aidoku-next --direction webtoon
# 当前基线 exit 1；唯一不符是返回 two-upper 的 fraction：期望 0.375，实际 0。

node reader-sequence/reader-sequence.mjs --root D:/Documents/aidoku-next --expect-gap
# 当前基线 exit 0：验证唯一已知反例及全部其他断言，打印 OBSERVED，不代表产品通过。
# 进度响应改变时程序会先报 fixture 契约变化；责任人按真实新响应更新投影后，
# 此观察模式应失败，不带 --expect-gap 的严格回归应变为 exit 0。
```

程序默认跑分页与长条两模式。每步输出独立的 `expected` / `actual` 章键、0 起页号、页内比例与完整锚点；不会只凭一条最终断言掩盖中间跳章。

原始日志位于本目录，未写入任何历史产物目录：

- `product-check.log`：开工 `node D:/Documents/aidoku-next/tools/product-check.mjs`，exit 0。
- `ltr.log`：分页严格回归，exit 0。
- `webtoon-before.log`：长条严格回归，exit 1，耗时 0.146 秒。
- `observed-gap.log`：两模式反例观察，exit 0；12 检查点，唯一不符为上篇的页内比例。首轮耗时 0.124 秒，增加真实进度投影守卫后结果相同。
- `syntax.log`、`navigation-syntax.log`、`anchor-syntax.log`：三个 `node --check` 均 exit 0。
- `evidence.jsonl`：保留本单新输出的所有检查点、迟到解码前后写入量、进度响应与匹配入参。所有内容都是合成数据。

## 同一操作下的逐步结果

下表页号是读者看到的 1 起页号；程序及证据文件为 0 起。

| 步骤 | 动作 | 预期章键 / 页 | 实际章键 / 页 | 分页比例 预期→实际 | 长条比例 预期→实际 | 画面锚点 |
|---|---|---|---|---|---|---|
| 1 | 打开第一话、解码 | one / 1 | one / 1 | 0→0 | 0→0 | 原话锚点一致 |
| 2 | 留下第 3 页迟到解码，读到末页 | one / 5 | one / 5 | 0→0 | 0→0 | 原话末页锚点一致 |
| 3 | 目录进入第二条，读第 3 页 | two-upper / 3 | two-upper / 3 | 0→0 | 0.375→0.375 | 上篇锚点一致 |
| 4 | 目录前进第三条，读第 3 页 | two-lower / 3 | two-lower / 3 | 0→0 | 0.625→0.625 | 下篇锚点一致、与上篇不同 |
| — | 完成第一话旧图的迟到解码 | 保持 two-lower | 保持 two-lower | 无新增写入 | 无新增写入 | 没有旧图覆盖 |
| 5 | 退出，按最近话重新打开 | two-lower / 3 | two-lower / 3 | 0→0 | 0.625→0.625 | 下篇原锚点一致 |
| 6 | 再从真实目录选第二条 | two-upper / 3 | two-upper / 3 | 0→0 | **0.375→0** | 上篇原锚点仍一致 |

第二条是**半读**而非已完成话，读者主动从目录前进第三条。该条件使反例区别于“已完成话重读从首页开始”的现有行为。默认第三话续读本身正确，缺陷出现在返回较早的半读话；不能将此结果笼统称为三话连读失败。

## 原导航与锚点对接，没有重写导航器

- `reader.js:3628-3638`：真实 `openNavigation` 把跳页接到 `jumpToPage`，选话接到 `switchChapter`。
- `reader-navigation.js:203-222`：测试真正提交页码表单与点击 `data-rd-chapter` 行，执行原 `go`、章索引差值和关闭抽屉逻辑。微型 DOM 只提供选择器与事件。
- `reader.js:2913-2925`、`:2821-2864`：执行原 `switchChapter`、`tryOnlineNavigation`、`chapterPosition` 与 `openReader`；没有替换它们。
- `reader-visual-anchor.js:28-37,46-55` 与 `reader-page-match.js:104-114`：使用原指纹与定位逻辑，实际比较确定性的 16×16 合成像素。对第二、第三条的定位入参分别断言其原锚点和全部本话图址。
- `reader.js:2479-2489,2603-2623`：旧节点解码跨会话晚到；程序断言它不能改变进度写入。
- 夹具取自现有 `tests/reader-progress.test.mjs:18-149` 的函数部分，不执行既有测例或消费他人报告；保留其原 `reader.js` 加载方法。只沿用原夹具的 DOM、计时与非导航视觉工具替身。

本单入口：`reader-sequence.mjs:17-26` 核对真实进度投影未变，`:29-37` 加载原夹具，`:83-116` 装配真实目录，`:136-145` 仅模拟已核对的进度响应，`:173-202` 运行三话、旧图晚到、退出与返回。

## 跨界根因与停手条件

冻结约束：`docs/spec/06-sources-and-translation.md:19` 要求页码、章身份和页内位置对应真实画面；`:46` 要求锚点按来源、作品、章节、页号、页数配对；`:103-104` 要求同号分篇保留原键、不同话不合并进度。本反例没有违反锚点隔离，违反的是半读话返回的页内位置。

1. `reader.js:3050-3056` 已发送当前章键、页号和 `page_fraction`。夹具确认上篇保存时发送 0.375，下篇保存时发送 0.625。
2. `crates/yejian-server/src/online_shelf.rs:625-644` 的逐话状态不存页内比例，`:712-736` 只将其放到作品的 `last_page_fraction`。
3. `crates/yejian-server/src/page_anchors.rs:43-59` 的逐话响应返回页号、页数与配对锚点，没有逐话比例。夹具严格保留这个响应形状，没有人为增加上篇比例。
4. `reader-failover.js:123-132` 只有目标是作品最近话才取作品的页内比例。最近话为下篇时，返回上篇得到其正确页号与锚点，但 `fraction = 0`。

**责任点：逐话进度存储/查询，以及 `reader-failover.js` 的逐话位置读取。** 两者都不在本单可写范围；`reader.js`、目录/译组/追更/进度服务只读。只改允许的导航或视觉锚点文件不能跨退出保存每话比例；把比例塞进 v1 画面描述或增加临时目录缓存会改变契约或掩盖持久化缺口，未采用。

因此没有生产修复，也没有“改后通过”。集中分派的恢复条件是授权相应责任模块补齐按原来源/作品/章节键配对的页内比例，按实际新响应更新本单的合成进度投影，再让严格回归恢复 exit 0。程序会检查当前真实 Rust 投影与逐话状态未变，避免服务契约变动后继续把旧夹具当作现状。应同时保留本例的分页对照、同号分篇隔离与旧图迟到断言。

## 交付边界

仅新增本单的 `reader-sequence/` 测例、报告和合成证据；生产模块零改动。专属补丁 `reader-sequence-regression.patch` 只添加这些文件，不含产品树已有脏改动。补丁相对真实产品树执行 `git apply --check`，不写入产品树；命令退出码记于 `patch-check.log`。

没有触及旧注册树、主线书架、桥、共享入口、规格、看板、译组、追更、真实数据、`preview/data`、`artifacts`、`app/`、既有进程、代理或远程来源。未进行构建、Rust 测试、开服务、浏览器或设备重验；本单授权仅为轻量专项证据，不自签产品通过。
