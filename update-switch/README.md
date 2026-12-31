# 追更目标专项：同号分篇、缺下载与手动标未读的迟到请求

## 结论与交付范围

这条新增合成场景未证实范围内缺陷。真实公开模块拒绝旧下篇结果，新点击准确打开上篇；来源停用且上篇缺下载时明确拒绝，不跳到已下载下篇。交付仅新增 `rust-reader/web-ui/tests/update-switch.test.mjs`，不修改 `update-target.js` 或 `update-reading.js`。

测试直接 import `D:/Documents/aidoku-next` 的两个公开模块及其真实依赖，不复制或替换选择算法。只有 API 输入、调用时序与下载记录为合成；测试禁止 fetch。没有浏览器、Rust 服务、真机或实读验收，也没有产品最终通过签字。

执行基线：`git worktree list` 登记 `D:/Documents/aidoku-next` 为 `work/yejian-cross-reader`，HEAD `8bd633f`，执行前 511 条未提交记录。隔离交付树初始 HEAD 同为 `8bd633f`，初始干净。实际测试读取产品未提交的 Folio 模块，而非旧注册树的裸 HEAD。

## 最小场景与精确判据

重用现有 `web-ui/tests/update-reading.test.mjs:6–25` 的来源 `s`、作品 `m`、A/B 交错目录和较新的 B 进度，新增 A 同号下篇键 `22`。完整键为 `[31,30,22,21,20,11,10]`；A 阅读正序为 `[10,20,22,30]`。上篇 `20` 与下篇 `22` 的话号均为 2。A10/A20 已读，A22 尚未开读；全书最近位置是 B21 的第 3/4 页，页内位置 0.75，画面锚点 `B-page`。

旧请求选择 A22 后，把 A20 手动标未读。该操作不改变目录版本 7；A20 页归零、completed=false、explicitly_unread=true，旧画面锚点清除。状态形状对应产品 `crates/yejian-server/src/online_shelf.rs:741–813` 的批量标记实现；没有执行 Rust 或持久化写入。

必须按身份和位置判别，不按数量判别：

- **线上页表迟到**：挂起 `getSourcePages(s,m,22)`，标 A20 未读后释放旧 22 页表。原请求须以 `changed` 消息拒绝；新点击返回 `(sourceId,mangaKey,workId,chapterKey,startPage)=(s,m,s::m,20,0)`，期望页数 0、页内位置 0、画面锚点 undefined，实际选中页为 `synthetic-20-page-0`。测例 `update-switch.test.mjs:86–102`。
- **本地清单迟到，只有下篇下载**：初始状态已读回，挂起书库清单；标 A20 未读后返回只含 `book22` 的旧清单。原请求须拒绝，且不请求来源。新点击不能用下篇代替上篇，须在线请求 `s,m,20`。测例 `:104–120`。
- **上篇缺下载、来源停用**：须拒绝“这话未下载，请先启用来源”，不发目录/页表请求；不能误开同号 A22。测例 `:122–130`。
- **未改状态的正对照**：同一迟到本地清单仍打开 `(s,m,s::m,22,0)`、`localBookId=book22`，不会借用 B21 的页码、页内位置或锚点；来源请求为零。交给阅读器后的 `verifyUpdate` 在 A20 改未读后也须拒绝。测例 `:132–148`。

**半读优先规则**：本场景 A22 尚未开读，只有 B21 半读。若 A22 自身仍有 A 组半读进度，按冻结契约应优先恢复 A22，不能把它仍被选中判成漏读 A20。

冻结依据：产品 `docs/spec/14-product-gaps.md:14`、`docs/spec/06-sources-and-translation.md:148–152`。旧证据已覆盖确认期间改组、单次位置变化及两话发布后的下载缺口（`reports/next-read-independent.md:21,25–30,50–56`）；本测例新增“同号分篇先前已读键重变未读、目录版本不变、下篇迟到结果与仅下篇下载”的组合，不重跑旧实读。

保护落点：产品 `update-target.js:43–54` 按逐键单话状态选择；`:80–93` 不以相邻下载替代缺失目标；`update-reading.js:43–49,63–66` 用新状态复核目标键、位置和完整导航键序列。缺下载的停用来源拒绝在 `update-reading.js:35`。

## 实际命令、输出与退出码

先在真实产品根执行：

```powershell
node tools/product-check.mjs
```

退出 0；真实输出“开工结构检查通过”。日志 `product-check.log`。

在本交付工作树执行：

```powershell
$env:UPDATE_SWITCH_PRODUCT_ROOT='D:/Documents/aidoku-next'
node --test rust-reader/web-ui/tests/update-switch.test.mjs
```

退出 0；tests 4 / pass 4 / fail 0 / cancelled 0 / skipped 0；进程测量 0.166 秒，Node 输出 duration_ms=98.4145。完整输出 `unit.log`。这只是本次新增合成测例的结果。

以下语法门均退出 0（合计进程测量 0.199 秒）：

```powershell
node --check rust-reader/web-ui/tests/update-switch.test.mjs
node --check D:/Documents/aidoku-next/rust-reader/web-ui/js/views/update-target.js
node --check D:/Documents/aidoku-next/rust-reader/web-ui/js/views/update-reading.js
git diff --cached --check
```

语法检查无输出，重定向记录在 `syntax.log`。构建、cargo、浏览器、服务及原生验收按本单边界未执行。

补丁由已暂存的新测例生成：

```powershell
git diff --cached --output=update-switch/update-switch.patch -- rust-reader/web-ui/tests/update-switch.test.mjs
git -C D:/Documents/aidoku-next apply --check D:/Documents/aidoku-worktrees/kettu-session-433dfe-f8cf4f39/update-switch/update-switch.patch
```

两条均退出 0；apply-check 无输出，记录 `apply-check.log`。只执行 `--check`，没有写回产品树。补丁仅新增一个测试文件（148 行）。

## 复跑与集中验收

绝对测例路径：`D:/Documents/aidoku-worktrees/kettu-session-433dfe-f8cf4f39/rust-reader/web-ui/tests/update-switch.test.mjs`。

绝对补丁路径：`D:/Documents/aidoku-worktrees/kettu-session-433dfe-f8cf4f39/update-switch/update-switch.patch`。

上面的 Node 命令可直接复跑；`UPDATE_SWITCH_PRODUCT_ROOT` 可显式指向待验产品工作树。补丁整合到产品后，不设该变量即可使用测试相邻的真实模块。测试不产生真实书库或持久化数据。

独立产品证伪/实读由集中验收方决定后续范围。本单没有新建独立 agent，也没有跨界模块修复或需要等待的技术阻塞；四个合成结果不能外推为全部追更竞态已关闭。
